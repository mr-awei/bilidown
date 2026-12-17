import os,json,subprocess,re,shutil,datetime
BASE=r'F:\抖音工具x64\作品\作者作品'
FF=r'F:\抖音工具x64\ffmpeg.exe'
OUT=r'E:\idy\prototype'
AUTHORS=['程响Echo','暴走羊','聂小雨','幺妹儿吖','林小初','百事小仙','虎牙青年Plus','她们','蓝光乐队','王不温柔','期末77','可惜是女子']
def probe(p):
    o=subprocess.run([FF,'-hide_banner','-i',p],capture_output=True,text=True,errors='ignore').stderr
    d=re.search(r'Duration: (\d+):(\d+):(\d+\.\d+)',o)
    dur=int(d.group(1))*3600+int(d.group(2))*60+float(d.group(3)) if d else 0
    v=re.search(r'Video:.*?, (\d{2,5})x(\d{2,5})',o)
    return dur,(int(v.group(1)),int(v.group(2))) if v else (0,0)
data={'authors':[],'works':[]}
for a in AUTHORS:
    ad=os.path.join(BASE,a)
    if not os.path.isdir(ad): print('skip',a); continue
    av=os.path.join(ad,'作者头像.jpg')
    an=''
    if os.path.exists(av): shutil.copy(av,os.path.join(OUT,'assets','avatars',a.replace(' ','_')+'.jpg'))
    info=os.path.join(ad,'作者信息.txt')
    if os.path.exists(info):
        for line in open(info,encoding='utf-8',errors='ignore'):
            if line.startswith('作者昵称'): an=line.split('：')[-1].strip()
    files=[]
    for root,dirs,fs in os.walk(ad):
        for f in fs:
            if f.lower().endswith('.mp4') and not f.startswith('图集视频'):
                files.append(os.path.join(root,f))
    files.sort(key=lambda p:os.path.getmtime(p),reverse=True)
    picks=files[:6]
    data['authors'].append({'name':a,'nick':an or a,'avatar':f'assets/avatars/{a.replace(" ","_")}.jpg' if os.path.exists(av) else '','count':len(files),'bytes':0})
    for i,p in enumerate(picks[:4]):
        name=os.path.basename(p)[:-4]
        m=re.match(r'^(\d{15,})([_-])?(.*)$',name)
        wid=m.group(1) if m else ''
        desc=m.group(3) if m else name
        mt=os.path.getmtime(p)
        dur,(w,h)=probe(p)
        cov=f'assets/covers/{a.replace(" ","_")}_{i}.jpg'
        subprocess.run([FF,'-y','-ss','1','-i',p,'-frames:v','1','-vf','scale=360:-2','-q:v','4',os.path.join(OUT,cov)],capture_output=True)
        rel=os.path.relpath(p,BASE).replace('\\','/')
        yq=re.search(r'(\d{4})年[\\/]第(\d)季度',p)
        data['works'].append({'id':wid or f'w{len(data["works"])}','author':a,'nick':an or a,'desc':desc,
            'date':datetime.datetime.fromtimestamp(mt).strftime('%Y-%m-%d'),'year':int(yq.group(1)) if yq else 0,
            'quarter':int(yq.group(2)) if yq else 0,'size':os.path.getsize(p),'duration':int(dur),
            'w':w,'h':h,'cover':cov,'video':'file:///'+p.replace('\\','/').replace('#','%23').replace(' ','%20'),
            'likes':int(abs(hash(wid))%90000)+1200 if wid else 0,'comments':int(abs(hash(wid+'c'))%3000)+30 if wid else 0})
json.dump(data,open(os.path.join(OUT,'data.json'),'w',encoding='utf-8'),ensure_ascii=False,indent=1)
print('authors',len(data['authors']),'works',len(data['works']))
