-- MY FINANCE: iPhone と Mac の同期用スキーマ（Supabase の SQL Editor に貼り付けて1回実行）
-- 何度実行しても安全（既存のデータは消さない）。アプリ側の実装は js/cloud.js
--
-- 設計
--  * records: アプリの全データ（取引 tx・領収書 rc・その他 misc）を1行1件で保存。本体は data(jsonb)
--  * rev: 行が追加・更新されるたびにサーバーが付ける単調増加の番号。各端末は「前回どこまで受け取ったか」を rev で覚える
--  * 削除は論理削除のみ（deleted / data.del）。行を消すポリシーは作らない（誤操作・不具合で消えないように）
--  * 本人以外の行は読めない・書けない（RLS: user_id = auth.uid()）
--  * 領収書の画像・PDF は非公開バケット receipts の「<ユーザーID>/<領収書ID>」に保存

create sequence if not exists public.records_rev_seq;

create table if not exists public.records (
  user_id uuid not null default auth.uid(),
  kind text not null check (kind in ('tx', 'rc', 'misc')),
  id text not null,
  data jsonb not null default '{}'::jsonb,
  deleted boolean not null default false,
  device_id text,
  client_updated timestamptz,
  rev bigint not null default 0,
  server_updated timestamptz not null default now(),
  primary key (user_id, kind, id)
);
create index if not exists records_user_rev_idx on public.records (user_id, rev);

-- 追加・更新のたびに rev を振り直す。同じユーザーの書き込みは1件ずつ順番に確定させる
-- （番号の小さい書き込みが後から確定して、端末が受け取り損ねることを防ぐ）
create or replace function public.records_bump_rev() returns trigger
language plpgsql set search_path = public as $$
begin
  perform pg_advisory_xact_lock(hashtextextended(new.user_id::text, 0));
  new.rev := nextval('public.records_rev_seq');
  new.server_updated := now();
  return new;
end $$;

drop trigger if exists records_bump_rev on public.records;
create trigger records_bump_rev before insert or update on public.records
  for each row execute function public.records_bump_rev();

alter table public.records enable row level security;

drop policy if exists records_select_own on public.records;
create policy records_select_own on public.records for select to authenticated
  using (user_id = auth.uid());
drop policy if exists records_insert_own on public.records;
create policy records_insert_own on public.records for insert to authenticated
  with check (user_id = auth.uid());
drop policy if exists records_update_own on public.records;
create policy records_update_own on public.records for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
-- delete のポリシーは意図的に作らない（削除は論理削除のみ）

revoke all on public.records from anon;
-- Supabase は public の新しいテーブルに全権限（delete・truncate を含む）を既定で与えるため、使わない権限は外す
-- （delete はポリシーが無いので元々0件になるが、truncate には行レベルの制御が効かないため明示的に外す）
revoke delete, truncate, references, trigger on public.records from authenticated;
grant select, insert, update on public.records to authenticated;
grant usage, select on sequence public.records_rev_seq to authenticated;

-- まとめて送信（端末 → サーバー）。各項目は「前回受け取った rev（base_rev）」付きで送られ、
-- サーバーの rev と一致する場合だけ書き込む。一致しなければ書き込まずに conflict と現在の行を返す（端末側で解決）。
-- p_items: [{kind, id, data, deleted, device_id, client_updated, base_rev, merge}]
--   merge=true のときは data を既存の内容に重ねる（「完全に削除」の印だけを付け、内容はサーバーに残す）
-- 戻り値: [{kind, id, rev, conflict, row}]（p_items と同じ順番）
create or replace function public.sync_push(p_items jsonb) returns jsonb
language plpgsql security invoker set search_path = public as $$
declare
  it jsonb;
  cur public.records%rowtype;
  uid uuid := auth.uid();
  base bigint;
  new_rev bigint;
  d jsonb;
  res jsonb := '[]'::jsonb;
begin
  if uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) > 200 then
    raise exception 'p_items must be an array of at most 200 items';
  end if;
  for it in select value from jsonb_array_elements(p_items) loop
    if (it->>'kind') not in ('tx', 'rc', 'misc') or coalesce(it->>'id', '') = '' or jsonb_typeof(it->'data') <> 'object' then
      raise exception 'invalid item';
    end if;
    base := nullif(it->>'base_rev', '')::bigint;
    select * into cur from public.records
      where user_id = uid and kind = it->>'kind' and id = it->>'id' for update;
    if not found then
      insert into public.records (user_id, kind, id, data, deleted, device_id, client_updated)
      values (uid, it->>'kind', it->>'id', it->'data', coalesce((it->>'deleted')::boolean, false),
              it->>'device_id', nullif(it->>'client_updated', '')::timestamptz)
      returning rev into new_rev;
      res := res || jsonb_build_array(jsonb_build_object('kind', it->>'kind', 'id', it->>'id', 'rev', new_rev, 'conflict', false));
    elsif base is null or cur.rev <> base then
      res := res || jsonb_build_array(jsonb_build_object('kind', it->>'kind', 'id', it->>'id', 'conflict', true,
        'row', jsonb_build_object('kind', cur.kind, 'id', cur.id, 'data', cur.data, 'deleted', cur.deleted,
                                  'rev', cur.rev, 'device_id', cur.device_id, 'client_updated', cur.client_updated)));
    else
      d := case when coalesce((it->>'merge')::boolean, false) then cur.data || (it->'data') else it->'data' end;
      update public.records
        set data = d, deleted = coalesce((it->>'deleted')::boolean, false),
            device_id = it->>'device_id', client_updated = nullif(it->>'client_updated', '')::timestamptz
        where user_id = uid and kind = it->>'kind' and id = it->>'id'
        returning rev into new_rev;
      res := res || jsonb_build_array(jsonb_build_object('kind', it->>'kind', 'id', it->>'id', 'rev', new_rev, 'conflict', false));
    end if;
  end loop;
  return res;
end $$;

revoke all on function public.sync_push(jsonb) from public, anon;
grant execute on function public.sync_push(jsonb) to authenticated;

-- 領収書の画像・PDF（非公開バケット。1ファイル最大 50MB = 無料プランの上限）
insert into storage.buckets (id, name, public, file_size_limit)
values ('receipts', 'receipts', false, 52428800)
on conflict (id) do update set public = false;

drop policy if exists receipts_select_own on storage.objects;
create policy receipts_select_own on storage.objects for select to authenticated
  using (bucket_id = 'receipts' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists receipts_insert_own on storage.objects;
create policy receipts_insert_own on storage.objects for insert to authenticated
  with check (bucket_id = 'receipts' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists receipts_update_own on storage.objects;
create policy receipts_update_own on storage.objects for update to authenticated
  using (bucket_id = 'receipts' and (storage.foldername(name))[1] = auth.uid()::text)
  with check (bucket_id = 'receipts' and (storage.foldername(name))[1] = auth.uid()::text);
-- 画像の delete ポリシーも作らない（端末から画像を消すことはしない）
