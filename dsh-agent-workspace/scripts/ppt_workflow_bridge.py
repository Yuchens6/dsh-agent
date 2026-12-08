"""Fixed entry points for the vendored PPT workflow; never executes caller code."""
import argparse
import contextlib
import importlib
import io
import json
import os
from pathlib import Path
import runpy
import sys
import hashlib
import time

root = Path(sys.argv[1]).resolve(strict=True)
request = json.load(sys.stdin)
project = root / "PPT模板规划" / "runs" / request["project"]
staged = None
recovery = root / ".input-staging" / request["project"]
if recovery.exists() and not (project/"inbox").exists():
    project.mkdir(parents=True,exist_ok=True)
    recovery.rename(project/"inbox")

def file_digest(path):
    result=hashlib.sha256()
    with path.open('rb') as source:
        for block in iter(lambda:source.read(1024*1024),b''):result.update(block)
    return result.hexdigest()

def confined(value, base=project):
    value = str(value)
    path = Path(value)
    if not path.is_absolute():
        path = base / path
    path = path.resolve()
    if not path.is_relative_to(base.resolve()):
        raise ValueError("Path is outside this project")
    if staged is not None and path.is_relative_to(project / "inbox"):
        return staged / path.relative_to(project / "inbox")
    return path

def check_json(value):
    # Data files may contain measured coordinates and prose, never host file paths.
    if isinstance(value, dict):
        for item in value.values(): check_json(item)
    elif isinstance(value, list):
        for item in value: check_json(item)
    elif isinstance(value, str):
        if "\x00" in value: raise ValueError("Invalid data")
        if Path(value).is_absolute(): confined(value)
        if value.replace("\\", "/").startswith("../"):
            raise ValueError("Relative traversal in data")

def validate_namespace(ns):
    for key, value in vars(ns).items():
        if key == "project":
            expected=str(project) if isinstance(value,Path) else request["project"]
            if str(value)!=expected: raise ValueError("Project is assigned by the host")
            continue
        if key in {"test_confirmation", "allow_paid_api"} and value:
            raise ValueError("Test approvals and direct paid API are unavailable")
        if key == "mode" and value not in (None, "agent_native", "manual"):
            raise ValueError("Use agent_native or manual image transport")
        if key == "capabilities" and value:
            raise ValueError("Capabilities are provided by the deployment")
        if key == "asset":
            setattr(ns,key,[role+"="+str(confined(path)) for role,path in (s.split("=",1) for s in value)])
        elif isinstance(value, Path):
            setattr(ns,key,confined(value))
        elif isinstance(value,list) and value and isinstance(value[0],Path):
            setattr(ns,key,[confined(v) for v in value])
    return ns

def execute():
    command=request["command"]
    args=request.get("args",[])
    if any(a.split("=",1)[0] in {"--project","--test-confirmation","--allow-paid-api","--capabilities"} for a in args):
        raise ValueError("Reserved workflow argument")
    project.mkdir(parents=True,exist_ok=True)
    os.chdir(project)
    if command in {"design","workflow","images"}:
        if command in {"design","workflow"}:
            folder=root/"PPT模板规划"; module="design_pipeline" if command=="design" else "workflow"; parser="arguments"
            argv=["workflow","--project",request["project"],*args]
        else:
            folder=root/"skills"/"ppt-image-generator"/"scripts"; module="generate"; parser="commands"
            argv=["generate","--project",str(project),*args]
        sys.path.insert(0,str(folder))
        service=importlib.import_module(module)
        original=getattr(service,parser)
        setattr(service,parser,lambda: validate_namespace(original()))
        sys.argv=argv
        service.main()
    elif command=="r28":
        # All file parameters are interpreted beneath the authorized project.
        allowed={"--work","--input","--source","--action-file"}
        flags={"--compact","--file-actions","--source-first","--sequential-layers","--foreground-components","--keyed-materials","--direct-source-boards","--isolated-title-reference"}
        parsed=[]; i=0
        while i<len(args):
            flag=args[i]; i+=1
            if flag in allowed and i<len(args):
                parsed.extend([flag,str(confined(args[i]))]); i+=1
            elif flag in flags: parsed.append(flag)
            else: raise ValueError("Unsupported R28 option")
        runtime=root/"ppt-rebuilder-king-test"/"work"/"compat-runtime"
        sys.path.insert(0,str(runtime)); os.chdir(runtime)
        import newpath.__main__ as engine
        status=engine.main(parsed)
        if status not in (None,0): raise ValueError("R28 requires correction; inspect the preserved action file")
    elif command=="render":
        if len(args)!=2: raise ValueError("render expects project PPTX path and output folder")
        source=confined(args[0]); destination=confined(args[1]); destination.mkdir(parents=True,exist_ok=True)
        sys.path.insert(0,str(root/"skills"/"ppt-layout-analyzer"/"scripts"))
        from render import Renderers
        renderer=Renderers()
        if not renderer.probe_com(): raise ValueError("PowerPoint renderer unavailable on this host")
        renderer.office("-Source",str(source),"-Destination",str(destination))
        print(json.dumps({"rendered":[str(p) for p in destination.rglob("*.png")]}))
    else: raise ValueError("Unknown workflow entry point")

if __name__=="__main__":
    capture=io.StringIO()
    # Only repeated failures are suppressed. Successful status/approval/export
    # semantics remain intact. Changed input or state immediately permits retry.
    guard_file=project/'.command-failures.json'
    attempts={}
    signature=None
    try:
        inputs=[]
        for folder in (project/'inbox',root/'PPT模板规划'):
            if folder.exists():
                for p in sorted(folder.rglob('*') if folder.name=='inbox' else folder.glob('*.py')):
                    if p.is_file():
                        inputs.append((str(p.relative_to(root)),file_digest(p)))
        for p in (project/'design/state.json',project/'workflow_state.json'):
            if p.exists():inputs.append((str(p.relative_to(root)),hashlib.sha256(p.read_bytes()).hexdigest()))
        signature=hashlib.sha256(json.dumps([request,inputs],sort_keys=True).encode()).hexdigest()
        if guard_file.exists():attempts=json.loads(guard_file.read_text(encoding='utf-8'))
        prior=attempts.get(signature,{})
        if prior.get('count',0)>=3 and time.time()-prior.get('at',0)<60:
            print(json.dumps({'ok':False,'error':'REPEATED_FAILURE: same input failed three times; correct the reported field or dependency before retrying',
                              'data':{'previous_error':prior.get('error'),'retry_after_seconds':60}},ensure_ascii=False))
            sys.exit(0)
        # Original start commands require an empty project. Staged inputs are
        # temporarily outside it and copied into the project by upstream itself.
        if request.get("command")=="workflow" and (request.get("args") or [None])[0] in {"start","start-content"} and (project/"inbox").is_dir():
            staged=root/".input-staging"/request["project"]
            staged.parent.mkdir(parents=True,exist_ok=True)
            (project/"inbox").rename(staged)
        with contextlib.redirect_stdout(capture): execute()
        output=capture.getvalue().strip()
        try: data=json.loads(output)
        except ValueError: data={"output":output}
        print(json.dumps({"ok":True,"data":data},ensure_ascii=False))
    except (Exception,SystemExit) as error:
        if isinstance(error,SystemExit) and error.code==0:raise
        if signature:
            previous=attempts.get(signature,{})
            attempts[signature]={'count':previous.get('count',0)+1,'at':time.time(),'error':str(error)[:2000]}
            attempts=dict(sorted(attempts.items(),key=lambda item:item[1]['at'])[-64:])
            project.mkdir(parents=True,exist_ok=True)
            guard_file.write_text(json.dumps(attempts),encoding='utf-8')
        print(json.dumps({"ok":False,"error":str(error),"data":{"output":capture.getvalue()[-32000:]}},ensure_ascii=False))
    finally:
        if staged is not None and staged.exists(): staged.rename(project/"inbox")
