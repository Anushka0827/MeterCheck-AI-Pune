"""Deploy the passenger build with per-project keys. No local .env file is uploaded."""
import os, sys, pathlib, subprocess, shutil, tempfile, secrets, json
ROOT=pathlib.Path(__file__).resolve().parents[1]
PROJECT=os.environ['GOOGLE_CLOUD_PROJECT']
ACCOUNT=os.environ['CLOUDSDK_CORE_ACCOUNT']
REGION='asia-south1'
SERVICE='metercheck-ai'
SA=f'metercheck-runtime@{PROJECT}.iam.gserviceaccount.com'
def gc(*args, data=None, capture=True):
    cmd=['gcloud',*args,'--account='+ACCOUNT,'--project='+PROJECT,'--quiet']
    sensitive = args[:2]==('services','api-keys')
    result=subprocess.run(cmd,input=data,text=True,stdout=subprocess.PIPE if capture else None,stderr=subprocess.PIPE if sensitive else None)
    if result.returncode and sensitive:
        sys.exit('Google API key operation failed: '+args[2]+'. Check API Keys permissions and restrictions.')
    result.check_returncode()
    return result.stdout
def value(*args):
    return gc(*args).strip()
def ensure_secret(name, content):
    if not value('secrets','list','--filter=name:'+name,'--format=value(name)').split('/')[-1]==name:
        gc('secrets','create',name,'--replication-policy=automatic','--data-file=-',data=content())
    gc('secrets','add-iam-policy-binding',name,'--member=serviceAccount:'+SA,'--role=roles/secretmanager.secretAccessor')
def create_key(name,targets,ref=None):
    params=['--api-target=service='+target for target in targets]
    if ref: params.append('--allowed-referrers='+ref+'/*')
    gc('services','api-keys','create','--display-name='+name,*params)
    keys=json.loads(gc('services','api-keys','list','--format=json'))
    key=next(k['name'] for k in keys if k.get('displayName')==name and not k.get('deleteTime'))
    result=value('services','api-keys','get-key-string',key,'--format=value(keyString)')
    if not result: raise RuntimeError('API key unavailable')
    return result
number=value('projects','describe',PROJECT,'--format=value(projectNumber)')
if not number.isdigit(): raise RuntimeError('Project access missing')
url=f'https://{SERVICE}-{number}.{REGION}.run.app'
gc('services','enable','run.googleapis.com','cloudbuild.googleapis.com','artifactregistry.googleapis.com','firestore.googleapis.com','secretmanager.googleapis.com','apikeys.googleapis.com','iam.googleapis.com','generativelanguage.googleapis.com','maps-backend.googleapis.com','routes.googleapis.com','places.googleapis.com','geocoding-backend.googleapis.com')
if SA not in value('iam','service-accounts','list','--format=value(email)').splitlines():
    gc('iam','service-accounts','create','metercheck-runtime')
gc('projects','add-iam-policy-binding',PROJECT,'--member=serviceAccount:'+SA,'--role=roles/datastore.user','--condition=None')
if not any(x.endswith('/(default)') for x in value('firestore','databases','list','--format=value(name)').splitlines()):
    gc('firestore','databases','create','--database=(default)','--location='+REGION,'--type=firestore-native')
ensure_secret('metercheck-session',lambda: secrets.token_urlsafe(48))
ensure_secret('metercheck-gemini',lambda:create_key('metercheck-gemini',['generativelanguage.googleapis.com']))
ensure_secret('metercheck-routing',lambda:create_key('metercheck-routing',['routes.googleapis.com','places.googleapis.com','geocoding-backend.googleapis.com']))
ensure_secret('metercheck-browser',lambda:create_key('metercheck-browser',['maps-backend.googleapis.com'],url))
with tempfile.TemporaryDirectory() as tmp:
    for name in ['config','public','lib','api','src']:
        shutil.copytree(ROOT/name,pathlib.Path(tmp)/name,ignore=shutil.ignore_patterns('.env*','.DS_Store','*.pem','*.key'))
    for name in ['package.json','Dockerfile','.dockerignore','.gcloudignore']:
        shutil.copy2(ROOT/name,tmp)
    gc('run','deploy',SERVICE,'--source='+tmp,'--region='+REGION,'--service-account='+SA,'--allow-unauthenticated','--set-env-vars=GOOGLE_CLOUD_PROJECT='+PROJECT+',GEMINI_MODEL=gemini-3.1-flash-lite,GEMINI_AGENT_MODEL=gemini-3.1-flash-lite','--set-secrets=SESSION_SECRET=metercheck-session:latest,GEMINI_API_KEY=metercheck-gemini:latest,GOOGLE_MAPS_API_KEY=metercheck-routing:latest,GOOGLE_MAPS_BROWSER_KEY=metercheck-browser:latest',capture=False)
subprocess.run(['curl','-fsS',url+'/api/health'],check=True)
print(url)
