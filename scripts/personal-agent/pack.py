"""Create a reproducible standalone desktop inbox ZIP with a root manifest."""
from pathlib import Path
import json,sys,zipfile
root=Path(__file__).resolve().parents[2]/"plugins/local/hm.plugin.personal-agent"
manifest=json.loads((root/"harnessmate-plugin.json").read_text(encoding="utf8"))
target=Path(sys.argv[1])/(manifest['id']+'-'+manifest['version']+'.zip')
target.parent.mkdir(parents=True,exist_ok=True)
files=['harnessmate-plugin.json','THIRD-PARTY-NOTICES.txt','index.mjs','engine.mjs','store.mjs',
       'browser.mjs','archive.mjs','qr.mjs','ui/index.html','ui/module.mjs']
with zipfile.ZipFile(target,"w") as z:
    for name in files:
        info=zipfile.ZipInfo(name,(2026,12,31,0,0,0))
        info.external_attr=0o100644<<16
        z.writestr(info,(root/name).read_bytes(),compress_type=zipfile.ZIP_DEFLATED)
with zipfile.ZipFile(target) as z:
    assert z.testzip() is None and len(z.namelist())==len(files)
print(target)
