import json,os,re
BASE=r'F:\抖音工具x64\作品\作者作品'
d=json.load(open('data.json',encoding='utf-8'))
for a in d['authors']:
    ad=os.path.join(BASE,a['name'])
    ids=set()
    for root,dirs,fs in os.walk(ad):
        for n in list(dirs)+list(fs):
            m=re.match(r'^(\d{15,})',n)
            if m: ids.add(m.group(1))
    a['count']=len(ids) or a['count']
    a['fav']=0; a['uid']=''
    info=os.path.join(ad,'作者信息.txt')
    if os.path.exists(info):
        for line in open(info,encoding='utf-8',errors='ignore'):
            if line.startswith('获赞数'):
                try:a['fav']=int(re.sub(r'[^0-9]','',line.split('：')[-1]) or 0)
                except:pass
            if line.startswith('作者UID'): a['uid']=line.split('：')[-1].strip()
            if line.startswith('作者抖音号'): a['douyin_id']=line.split('：')[-1].strip()
json.dump(d,open('data.json','w',encoding='utf-8'),ensure_ascii=False,indent=1)
open('data.js','w',encoding='utf-8').write('window.DATA='+json.dumps(d,ensure_ascii=False)+';')
print([(a['name'],a['count'],a.get('fav')) for a in d['authors']])
