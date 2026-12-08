from reportlab.pdfgen import canvas
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
import sys
pdfmetrics.registerFont(UnicodeCIDFont('HeiseiKakuGo-W5'))
c = canvas.Canvas(sys.argv[1])
c.setFont('HeiseiKakuGo-W5', 14); c.drawString(50, 800, 'テストカード ご利用明細 2026年12月お支払い分')
c.setFont('HeiseiKakuGo-W5', 10); c.drawString(50, 780, 'カード番号 ****-****-****-1111')
y = 750
c.drawString(50, y, '利用日'); c.drawString(130, y, '利用店名・商品名'); c.drawString(330, y, '利用者'); c.drawString(380, y, '支払方法'); c.drawString(450, y, '利用金額'); c.line(45, y-4, 550, y-4)
rows = [('2026/12/01','カフェ テスト','本人','1回払い','1,320'),('2026/12/03','ブックストア テスト','本人','1回払い','2,750'),('2026/12/04','ファミリーマート 渋谷店','本人','1回払い','498')]
for r in rows:
    y -= 20
    c.drawString(50, y, r[0]); c.drawString(130, y, r[1]); c.drawString(330, y, r[2]); c.drawString(380, y, r[3]); c.drawRightString(500, y, r[4]); c.line(45, y-4, 550, y-4)
c.drawString(50, y-30, 'ご請求金額合計  4,568')
c.save()
