-- docs/supabase/schema.sql の検査（stub.sql → schema.sql（2回）→ このファイル の順に実行。失敗すると ERROR で止まる）
\set ON_ERROR_STOP 1
\set A '11111111-1111-1111-1111-111111111111'
\set B '22222222-2222-2222-2222-222222222222'

-- 1. ログインしていない（anon）は records を読めない・書けない・sync_push を呼べない
set role anon;
do $$ begin
  begin perform 1 from public.records limit 1; raise exception 'FAIL: anon が records を読めた';
  exception when insufficient_privilege then null; end;
  begin perform public.sync_push('[]'::jsonb); raise exception 'FAIL: anon が sync_push を呼べた';
  exception when insufficient_privilege then null; end;
end $$;
reset role;

-- 2. 本人 A の送信: 新規は rev が付く。base_rev が一致すれば更新、違えば競合で書き込まない
set role authenticated;
select set_config('request.jwt.claim.sub', :'A', false);
do $$ declare r jsonb; r1 bigint; r2 bigint; begin
  r := public.sync_push('[{"kind":"tx","id":"t1","data":{"id":"t1","amount":1000},"deleted":false,"device_id":"iphone","client_updated":"2026-12-10T00:00:00Z"},
                          {"kind":"rc","id":"r1","data":{"id":"r1","cloud":{"path":"x"}},"deleted":false,"device_id":"iphone"}]'::jsonb);
  assert jsonb_array_length(r) = 2 and (r->0->>'conflict')::boolean = false, 'FAIL: 新規の送信 ' || r;
  r1 := (r->0->>'rev')::bigint;
  assert r1 > 0 and (r->1->>'rev')::bigint > r1, 'FAIL: rev が増えていない ' || r;
  -- 正しい base_rev で更新
  r := public.sync_push(jsonb_build_array(jsonb_build_object('kind','tx','id','t1','data','{"id":"t1","amount":1200}'::jsonb,'deleted',false,'device_id','mac','base_rev',r1)));
  assert (r->0->>'conflict')::boolean = false, 'FAIL: 正しい base_rev の更新が競合になった ' || r;
  r2 := (r->0->>'rev')::bigint; assert r2 > r1, 'FAIL: 更新で rev が増えない';
  -- 古い base_rev（別の端末が先に更新した）→ 競合。サーバーの内容は変わらない
  r := public.sync_push(jsonb_build_array(jsonb_build_object('kind','tx','id','t1','data','{"id":"t1","amount":9999}'::jsonb,'deleted',false,'device_id','iphone','base_rev',r1)));
  assert (r->0->>'conflict')::boolean and (r->0->'row'->'data'->>'amount') = '1200', 'FAIL: 古い base_rev で上書きされた ' || r;
  -- base_rev 無し（同期前の端末から同じ ID）→ 上書きせず競合
  r := public.sync_push('[{"kind":"tx","id":"t1","data":{"id":"t1","amount":5}}]'::jsonb);
  assert (r->0->>'conflict')::boolean, 'FAIL: base_rev 無しで既存の行を上書きした';
  assert (select (data->>'amount') from public.records where kind='tx' and id='t1') = '1200', 'FAIL: 内容が変わった';
  -- merge（完全削除の印）は既存の内容を残して印だけ重ねる
  r := public.sync_push(jsonb_build_array(jsonb_build_object('kind','tx','id','t1','data','{"id":"t1","del":"2026-12-10","purged":"2026-12-10"}'::jsonb,'deleted',true,'merge',true,'base_rev',r2)));
  assert (r->0->>'conflict')::boolean = false, 'FAIL: merge ' || r;
  assert (select data->>'amount' = '1200' and deleted from public.records where kind='tx' and id='t1'), 'FAIL: merge で内容が消えた';
  -- 不正な入力は拒否（201件以上・種類の誤り）
  begin perform public.sync_push((select jsonb_agg(jsonb_build_object('kind','tx','id','n'||g,'data','{}'::jsonb)) from generate_series(1,201) g));
    raise exception 'FAIL: 201件を受け付けた'; exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.sync_push('[{"kind":"zz","id":"a","data":{}}]'::jsonb);
    raise exception 'FAIL: 不正な kind を受け付けた'; exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  -- 行の削除はできない（論理削除のみ）
  begin delete from public.records where id = 't1'; exception when insufficient_privilege then null; end;
  assert (select count(*) from public.records where id = 't1') = 1, 'FAIL: 行を削除できた';
  begin truncate public.records; raise exception 'FAIL: truncate できた';
  exception when insufficient_privilege then null; end;
end $$;

-- 3. 別の利用者 B: A のデータは見えない・上書きできない・A の名義で作れない
select set_config('request.jwt.claim.sub', :'B', false);
do $$ declare r jsonb; begin
  assert (select count(*) from public.records) = 0, 'FAIL: B に A の行が見えた';
  r := public.sync_push('[{"kind":"tx","id":"t1","data":{"id":"t1","amount":1}}]'::jsonb);
  assert (r->0->>'conflict')::boolean = false, 'FAIL: B 自身の行を作れない';
  begin insert into public.records (user_id, kind, id, data) values ('11111111-1111-1111-1111-111111111111', 'tx', 'evil', '{}');
    raise exception 'FAIL: A の名義で行を作れた'; exception when insufficient_privilege then null; end;
  update public.records set data = '{"x":1}' where user_id = '11111111-1111-1111-1111-111111111111';
  assert not found, 'FAIL: A の行を更新できた';
end $$;

-- 4. 画像: 自分のフォルダだけ。他人のフォルダは読めない・置けない。削除できない
do $$ begin
  insert into storage.objects (bucket_id, name) values ('receipts', '22222222-2222-2222-2222-222222222222/r1');
  begin insert into storage.objects (bucket_id, name) values ('receipts', '11111111-1111-1111-1111-111111111111/x');
    raise exception 'FAIL: 他人のフォルダに画像を置けた'; exception when insufficient_privilege then null; end;
  begin insert into storage.objects (bucket_id, name) values ('receipts', 'r1');
    raise exception 'FAIL: フォルダの外に画像を置けた'; exception when insufficient_privilege then null; end;
  delete from storage.objects where bucket_id = 'receipts';
  assert not found, 'FAIL: 画像を削除できた';
end $$;
select set_config('request.jwt.claim.sub', :'A', false);
do $$ begin
  insert into storage.objects (bucket_id, name) values ('receipts', '11111111-1111-1111-1111-111111111111/r1');
  assert (select count(*) from storage.objects) = 1, 'FAIL: A に B の画像が見えた';
end $$;
reset role;

-- 5. バケットは非公開・1ファイル 50MB
do $$ begin
  assert (select not public and file_size_limit = 52428800 from storage.buckets where id = 'receipts'), 'FAIL: バケットの設定';
end $$;
\echo 'schema check: ALL PASS'
