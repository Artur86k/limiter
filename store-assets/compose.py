import sys
from PIL import Image, ImageDraw, ImageFont, ImageFilter
ROOT='E:/Project/chrome_ext/limiter/'
OUT=ROOT+'store-assets/'
BOX=(3027,127,3577,996)
F=lambda n,s: ImageFont.truetype('C:/Windows/Fonts/'+n,s)
W,H=1280,800

def background():
    bg=Image.open(ROOT+'bg_image.jpg').convert('RGB')
    s=max(W/bg.width,H/bg.height); bg=bg.resize((round(bg.width*s),round(bg.height*s)),Image.LANCZOS)
    x=(bg.width-W)//2; bg=bg.crop((x,0,x+W,H)).filter(ImageFilter.GaussianBlur(3))
    shade=Image.new('L',(W,H))
    d=ImageDraw.Draw(shade)
    for x in range(W): d.line([(x,0),(x,H)],fill=int(215-110*x/W))   # darker on the left
    return Image.composite(Image.new('RGB',(W,H),(8,12,24)),bg,shade)

def rounded(im,r):
    m=Image.new('L',im.size,0); ImageDraw.Draw(m).rounded_rectangle((0,0,im.width-1,im.height-1),r,fill=255); return m

def paste_card(canvas,card,x,y,r=14):
    sh=Image.new('L',(W,H),0); ImageDraw.Draw(sh).rounded_rectangle((x+6,y+14,x+card.width+6,y+card.height+14),r,fill=170)
    canvas.paste(Image.new('RGB',(W,H),(0,0,0)),(0,0),sh.filter(ImageFilter.GaussianBlur(18)))
    canvas.paste(card,(x,y),rounded(card,r))
    ImageDraw.Draw(canvas).rounded_rectangle((x,y,x+card.width-1,y+card.height-1),r,outline=(71,85,105),width=1)

def text(canvas,x,y,title,sub):
    d=ImageDraw.Draw(canvas)
    tf=F('segoeuib.ttf',50); sf=F('segoeui.ttf',25)
    for line in title.split('\n'):
        d.text((x,y),line,font=tf,fill=(241,245,249)); y+=62
    y+=14
    d.rounded_rectangle((x,y,x+64,y+5),2,fill=(59,130,246)); y+=26
    for line in sub.split('\n'):
        d.text((x,y),line,font=sf,fill=(203,213,225)); y+=36
    return y

def popup(shot,h=720):
    p=Image.open(ROOT+'deb/'+shot).convert('RGB')
    if p.width>1000: p=p.crop(BOX)   # full-screen capture: cut the window out
    return p.resize((round(p.width*h/p.height),h),Image.LANCZOS), p

def make(name,shot,title,sub,inset=False):
    c=background()
    card,raw=popup(shot)
    px=W-card.width-80; paste_card(c,card,px,(H-card.height)//2)
    y=text(c,70,150 if not inset else 90,title,sub)
    if inset:   # magnified transfer curve
        pl=raw.crop((91,625,530,853))  # inside the plot box border
        s=500/pl.width; pl=pl.resize((500,round(pl.height*s)),Image.LANCZOS)
        paste_card(c,pl,70,y+20,10)
    c.save(OUT+name,optimize=True); print(name,c.size)

make('store_1_any_site.png','Screenshot 2026-12-06 155210.png',
     'Tame sudden\nvolume spikes','Smooth, real-time limiting for any\nvideo, stream or music player.\nNatural sound, no jumps in loudness.')
make('store_2_never_clips.png','Screenshot 2026-12-06 155048.png',
     'Louder, but\nnever clipping','Normalize Output keeps the loudest\npeaks just below 0 dB, even with\n+26 dB of makeup gain.')
make('store_3_see_it_work.png','Screenshot 2026-12-06 153814.png',
     'See exactly what\nit is doing','Live input/output meters and a\ntransfer curve with the soft knee\nhighlighted.',inset=True)
make('store_4_presets.png','popup_music.png',
     'A preset for\nevery kind of audio','Smooth, Music, Voice and Aggressive,\nor fine-tune and save your own.\nThe knee is shown on the curve.')
