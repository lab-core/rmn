# Reconaissance des matricules et notes

[![Tests](https://github.com/lab-core/rmn/actions/workflows/tests.yml/badge.svg?branch=main)](https://github.com/lab-core/rmn/actions/workflows/tests.yml)
[![Docker images](https://github.com/lab-core/rmn/actions/workflows/docker-publish-all.yml/badge.svg)](https://github.com/lab-core/rmn/actions/workflows/docker-publish-all.yml)
[![Dependency audit](https://github.com/lab-core/rmn/actions/workflows/dependency-audit.yml/badge.svg)](https://github.com/lab-core/rmn/actions/workflows/dependency-audit.yml)
[![Docker Hub](https://img.shields.io/docker/v/rmni/server?sort=semver&logo=docker&label=rmni%2F*)](https://hub.docker.com/u/rmni)

[![server](https://img.shields.io/docker/image-size/rmni/server/latest?label=server)](https://hub.docker.com/r/rmni/server)
[![executor](https://img.shields.io/docker/image-size/rmni/executor/latest?label=executor)](https://hub.docker.com/r/rmni/executor)
[![webapp](https://img.shields.io/docker/image-size/rmni/webapp/latest?label=webapp)](https://hub.docker.com/r/rmni/webapp)
[![socketio](https://img.shields.io/docker/image-size/rmni/socketio/latest?label=socketio)](https://hub.docker.com/r/rmni/socketio)

[![Python](https://img.shields.io/badge/python-3.13%20%7C%203.14-3776AB?logo=python&logoColor=white)](services/server)
[![Flask](https://img.shields.io/badge/flask-3.1-000000?logo=flask&logoColor=white)](services/server)
[![Angular](https://img.shields.io/badge/angular-22-DD0031?logo=angular&logoColor=white)](services/webapp/ng)
[![Kubernetes](https://img.shields.io/badge/kubernetes-KEDA%20ScaledJob-326CE5?logo=kubernetes&logoColor=white)](deployment)

### Minimum configuration

To use the webapp, you need one of the following versions at minimum for your browser:
- Chrome 119
- Edge 119
- Firefox 121
- Safari 17.4

### User guide

The step-by-step user guide (in French), from the Moodle assignment to the grades handed back, is in [services/webapp/ng/src/assets/guide](services/webapp/ng/src/assets/guide/README.md). The webapp shows the same pages under **Guide**, and the **?** bubbles of its screens link to them. In short:

- Create a Moodle assignment with the offline grading worksheet and feedback files, no blind marking, and the matricule shown.
- Define a template to mark the zone where to search the grades and matricules (if necessary). If searching matricules, the app will also automatically search for the matricule on the top right corner of all pages except the front page, unless "Aucun" is picked as the template of the later pages (matricule read on the front page only).
- Start a new correction with the zip of the copies and the Moodle grading worksheet. A template can have more grade boxes than the exam has questions: check "Ignorer" for the unused questions (0 page, 0 point). They are skipped everywhere and their box is left blank on the front page. If a column matching the regex '(?i)(gr|groupe?s?)$' is found, the corresponding content will be used to separate the copies into sub directories. The csv file must include a 'Matricule' column as well as a 'Nom complet' column.
- Then validate grades and matricules.
- Then finalize and download the resulting csv file, all the copies renamed and split into groups (if provided), and the zip files to upload to Moodle (as well as the csv file).

The screenshots of the guide are taken on fictitious copies by [tools/docs-capture](tools/docs-capture/README.md).

### General information for installation

##### Nginx
You should deploy an nginx reverse proxy to point to the kubernetes server. You may adapt the nginx.conf file for this purpose (especially, enter your own certificate and set your server name).

##### Mongo
Mongo is run within the kubernetes cluster now.

##### File storage
The server and the executors share the copies, and keep them persistently, in one directory of the node (`/data/nfs`), mounted directly or, on a multi-node cluster, served by an in-cluster NFS server (see "Storage").

## Tests

Every service has a unit test suite that needs no running MongoDB, Redis,
Socket.IO server or browser session: the Python suites use in-memory doubles
(`mongomock`, `fakeredis`, the Flask and Flask-SocketIO test clients) and the
webapp uses Angular's `HttpTestingController` in a headless Chrome. CI
(`.github/workflows/tests.yml`) detects which services a change touches and runs
only their suites; the others are reported as skipped, which satisfies the
required checks of `main`. Nothing builds a Docker image. Every job has a
timeout, every Python test fails after 60 s (`pytest-timeout`) and every Jasmine
spec after 10 s.

| Service  | From `services/<service>` |
|----------|---------------------------|
| common   | `pip install -e . pytest && python -m pytest` (the contracts shared by server, executor and webapp, see `services/common/README.md`; `python -m rmn_common.typescript` regenerates the webapp's enums, the webapp images do it at build time) |
| server   | `pip install -r requirements-dev.txt && python -m pytest` |
| executor | `pip install -r requirements-dev.txt && python -m pytest` (Python 3.13; the digit model runs through LiteRT, no TensorFlow needed: about 500 MB of packages) |
| socketIO | `pip install -r requirements-dev.txt && python -m pytest` |
| webapp   | `cd ng && npm ci && npx ng test --watch=false --browsers=ChromeHeadlessCI` (`npm test` opens Chrome and re-runs on change) |
| nginx    | `docker build -t rmn-nginx . && docker run --rm rmn-nginx nginx -t` |

Use one virtualenv per Python service (their pins differ); the server and
executor `requirements-dev.txt` also install `services/common` in editable
mode. The executor tests
skip nothing: the recognition tests run the TFLite digit model on real scan
crops (`tests/fixtures/recognition`).

## Docker builds

The Dockerfiles copy and install the dependencies before the source, so a code
change only rebuilds the last `COPY` layer, and the pip/npm download caches are
kept between builds (`RUN --mount=type=cache`, BuildKit). CI publishes a layer
cache next to each image (`rmni/<service>:buildcache`) and `docker-compose.yml`
points `cache_from` at it, so a local build downloads the apt/pip/npm layers
instead of rebuilding them:
```
docker compose build   # pulls the cached layers, builds only your code
```
To run the published images without building, replace `build:` with
`image: rmni/<service>:main` for that service.

## Minikube
You can use the ```minikube-helper.sh``` script. Otherwise, you have more details below.

To start minikube with 2 cpus and 10G of memory:
```
minikube start --vm-driver=docker --memory=10986 --cpus=2
```

The node folders of the Mongo database and of the shared storage need to be created the first time:
```
minikube ssh
sudo mkdir -p /data/nfs /data/mongo
```

#### Ingress
nginx is only used as a reverse proxy to redirect all requests to kubernetes and to handle certificates.
All the routing part is handle by ingress (i.e., nginx in kubernetes). Ingress needs to be enabled in minikube:
```
minikube addons enable ingress
```

#### KEDA update
Use the newest KEDA whose tested window includes the cluster's Kubernetes
version (see the [compatibility matrix](https://keda.sh/docs/latest/operate/cluster/#kubernetes-compatibility)):
KEDA 2.12 (latest patch: 2.12.1, used below) covers Kubernetes 1.26 - 1.28.
`--server-side` is required because the ScaledJob CRD is too large for a
client-side apply.
```
kubectl apply --server-side -f https://github.com/kedacore/keda/releases/download/v2.12.1/keda-2.12.1.yaml
kubectl get pods -n keda        # operator, metrics-apiserver and admission-webhooks Running
kubectl get scaledjob            # job-executor READY/ACTIVE True
```
Upgrading in place from KEDA 2.9 needs two extra steps, otherwise the apply
stops half-way (admission webhook created, operator and metrics server left on
the old version, `kubectl` printing `the server is currently unable to handle
the request` for `external.metrics.k8s.io`):

- the `keda-metrics-apiserver` Service renamed its ports (2.9: `metrics:9022`,
  2.12: `metrics:8080`); a server-side apply merges both lists and fails with
  `spec.ports[3].name: Duplicate value: "metrics"`. Delete the Service first,
  the apply recreates it immediately;
- the Deployments were created by a client-side apply and still own their
  `resources`/`env` fields: add `--force-conflicts` (the two
  `failed to migrate ... last-applied-configuration` warnings are harmless).
```
kubectl delete svc -n keda keda-metrics-apiserver
kubectl apply --server-side --force-conflicts -f https://github.com/kedacore/keda/releases/download/v2.12.1/keda-2.12.1.yaml
```
Since the node pulls images slowly, pre-pull the three
`ghcr.io/kedacore/*:2.12.1` images with `minikube ssh -- docker pull ...` first
so the operator is not down for long: no executor Job is started while it
restarts.

Do not stay on KEDA < 2.10.1 with a recent kubectl: its metrics server answers
the discovery of `external.metrics.k8s.io/v1beta1` with an empty list when no
ScaledObject exists (a ScaledJob is not enough), and every kubectl command prints
`couldn't get resource list for external.metrics.k8s.io/v1beta1: Got empty
response`. Fixed upstream and shipped from KEDA 2.10.1. KEDA < 2.10 also never
resets a ScaledJob's `Ready` condition to True after a transient failure.

#### Secrets
All service credentials live in a single Kubernetes Secret named `rmn-secrets`
(MongoDB user/password, the Redis password, the `/admin/*` `ADMIN_API_KEY`, and
the Slack token). The manifests reference it with `secretKeyRef`; no credential
is committed. Create it **before** deploying:
```
kubectl create secret generic rmn-secrets \
  --from-literal=mongodb-user=adminuser \
  --from-literal=mongodb-password="$(openssl rand -hex 24)" \
  --from-literal=redis-password="$(openssl rand -hex 24)" \
  --from-literal=admin-api-key="$(openssl rand -hex 32)" \
  --from-literal=slack-token=""     # xoxb-... or empty to disable health-check pings
```
(Or copy `deployment/secrets.example.yml` to `deployment/secrets.yml`, fill it
in, and `kubectl apply -f deployment/secrets.yml` — that file is gitignored.)

The same file can be generated instead of hand-edited:
```
scripts/generate-secrets.sh                  # fresh random values, slack-token empty
scripts/generate-secrets.sh --from-env .env  # reuse the docker-compose credentials
scripts/generate-secrets.sh --slack-token xoxb-...
kubectl apply -f deployment/secrets.yml
```
It never overwrites an existing `secrets.yml`: move the old file away first if
you want a new one (the Mongo root password cannot be changed by rewriting the
Secret alone).
The KEDA redis scaler authenticates via the `redis-trigger-auth`
`TriggerAuthentication` in `deployment/executor.yml`, which reads the same
`redis-password`. On an existing Mongo volume the root password is fixed at
first init; to change it, rotate inside mongo (`db.changeUserPassword`) then
update the Secret.

#### Deploy all services
`deployment/kustomization.yaml` lists every manifest (it leaves out
`secrets.example.yml` so the placeholder credentials are never installed).
Once `rmn-secrets` exists, deploy the whole stack from the repository root:
```
kubectl apply -k deployment/
```
To preview the rendered manifests without applying them: `kubectl kustomize deployment/`.

#### Public hostname
The site hostname is defined once, in the `rmn-config` ConfigMap generated by
`deployment/kustomization.yaml` (`host=rmn.mgi.polymtl.ca`). Kustomize copies it
into both Ingress rules (`deployment/replacements.yaml`) and the server and
socketIO Deployments read it for their CORS allow-lists (`CORS_ORIGINS`,
`SOCKETIO_CORS_ORIGINS`; unset, both accept every origin). To deploy against another host
(staging, minikube) without editing any file:
```
scripts/deploy.sh rmn.example.org            # apply
scripts/deploy.sh rmn.example.org --dry-run  # only print the manifests
```

#### Time zone
Containers run in UTC. `rmn-config.timezone` (default `America/Montreal`) is
passed as `TZ` to the server and executor pods, so their logs and the dates
they print are local; the Slack dead-man's-switch alert shows both, e.g.
`alive on Friday, September 04, 2026 at 01:27 PM EDT (2026-09-04 17:27 UTC)`.
docker-compose sets the same `TZ` (override it in `.env`).

#### Rotating the Slack token
The Slack token was committed to git history, so it must be regenerated in the
Slack app settings (revoking the old one) — that is the actual fix. Then update
the cluster Secret and roll the server with the helper:
```
scripts/rotate-slack-token.sh <new-xoxb-token>
```
It patches `rmn-secrets`, `kubectl rollout restart deployment/server`, and — if a
local `.env` is present — updates `SLACK_TOKEN` there too. To purge the old token
from history entirely, use `git filter-repo` (separate, history-rewriting step).

#### Modify deployment
Once a deployment yml file has been modified, re-apply the kustomization (applying
a single file with `-f` skips the host replacement, so `ingress.yml` would be
deployed with its `RMN_HOST` placeholder):
```
kubectl apply -k deployment/
```
Then, to ensure the new pods are created, rollout the service for a deployment:
```
kubectl rollout restart deployment <modified deployment>
```
Or delete the corresponding pods for a Replication Controller:
```
kubectl delete pods <modified deployment pod>
```

#### New images are pulled automatically
The services run `rmni/<service>:main`. When CI publishes a new image under
that tag, the `image-update` CronJob (`deployment/image-update.yml`, every 5
minutes, at :02, :07, ...) rolls out `server`, `socketio` and `webapp`, and posts it to the
sentinel's Slack channel. It compares the digest the tag points at on Docker
Hub with the running pods' image, and records the digest it rolled out for in
the pod template annotation `rmn/image-digest`, so each image is rolled out
once. The executor and trainer Jobs run the newest image anyway, since each
run pulls the tag; but when `rmni/executor:main` changes, the CronJob also
wakes an executor (`/admin/executor`, like `minikube-helper.sh -r`) so that
its large image is already on the node when a task comes. The digest it woke
one for is the annotation `rmn/executor-digest` of the CronJob.
Docker Hub or the server out of reach is only logged and retried at the next
run; the Job fails only when the cluster refuses something (a missing
Deployment, a denied patch). Without an `admin-api-key` the executor is left
alone.

A release tag (`v*`) publishes `rmni/<service>:<version>` only, not `:main`:
run the "Publish All Docker images" workflow on `main` for the cluster to pick
the release up.

To see what it would do, or to stop it while you deploy by hand:
```
deployment/image-update.sh --dry-run --executor job-executor server socketio webapp
kubectl patch cronjob image-update -p '{"spec":{"suspend":true}}'   # false to resume
```

#### If deploys suddenly crawl again

Between roughly September and 2026-10-09, a `docker pull` inside the minikube
node ran at about 10 KB/s: a 99 MB image took six and a half minutes, and a
three-service rollout thirteen, because the kubelet pulls one image at a time.
It was not minikube, Kubernetes, the registry or the disk — every bridged
container on the host was affected, inbound only. Hyper-V's vSwitch coalesced
inbound segments into pairs too large for the 1500-byte bridge, so the kernel
dropped them while forwarding and counted them in `Ip.FragFails`. Fixed on the
hypervisor with `Set-VMSwitch -EnableSoftwareRsc $false`; pulls went from
6m45s to 2s. The images are pulled normally again, and the preload stopgap
(#227) was removed in the pull request that added this note.

Two commands localise it if it ever returns, no Kubernetes needed:

```
docker run --rm --network host   curlimages/curl -s -o /dev/null -w '%{speed_download}\n' https://speed.cloudflare.com/__down?bytes=10000000
docker run --rm --network bridge curlimages/curl -s -o /dev/null -w '%{speed_download}\n' https://speed.cloudflare.com/__down?bytes=10000000
```

A large gap between the two, with `grep FragFails /proc/net/snmp` climbing on
the host during the second, is the same fault. #227 has the full diagnosis.

#### Cluster sentinel (health checks)
`deployment/k8s-health.sh` (also `scripts/k8s-health.sh`) inspects the cluster
with `kubectl` and reports anything unhealthy: API readiness, node
Ready/pressure, pods (Pending too long, CrashLoopBackOff, image pull errors,
containers not ready, restart count, OOMKilled, failed job pods), Deployments and
ReplicationControllers missing replicas, failed executor Jobs, CronJobs without
a recent success (48 h, or the hours in a CronJob's `rmn/success-window-hours`
annotation, which the monthly `storage-report` sets), KEDA ScaledJob readiness, PVC/PV not Bound, recent Warning
events and HTTP probes of the public host (`/`, `/api/`, `/socket.io/`).
Exit code: 0 healthy, 1 warnings, 2 critical, 3 API unreachable.
```
scripts/k8s-health.sh                       # full report
scripts/k8s-health.sh -q --host rmn.mgi.polymtl.ca   # silent when healthy
scripts/k8s-health.sh --help                # thresholds, Slack options
```
The `health-sentinel` CronJob (`deployment/health-sentinel.yml`, part of the
kustomization) runs it in-cluster every 15 minutes under a read-only service
account and posts to Slack (`rmn-config.slack-channel`, token from
`rmn-secrets.slack-token`) **only when the set of issues changes**, plus one
"recovered" message when they clear; the last state lives in the
`health-sentinel-state` ConfigMap. A run that is stuck is killed after 10 min.
Check it with `kubectl get cronjob health-sentinel` and
`kubectl logs job/<health-sentinel-...>`.

The CronJob runs with `--exit-zero`: a run that finds issues still completes
successfully (the findings go to Slack and the job log), so a sentinel pod in
`Error` means the script itself could not run (API unreachable, crash, killed
by the 10 min deadline). Without that flag the sentinel's own failed Jobs would
trip its "jobs failed in the last 24h" and "cronjob without a recent success"
checks and keep the warning alive after the real issue was fixed. When
upgrading from a version without the flag, delete the old failed sentinel jobs
so they stop showing up for 24 h:
```
kubectl get jobs -o name | grep health-sentinel | while read -r j; do kubectl delete "$j"; done
```

#### `FailedCreatePodSandBox` and HTTP probes returning 000
The node's iptables (1.8.4, nf_tables backend) fails when several pods start in
the same second (`iptables -t nat -S --wait: exit status -1` in the event), and
the bridge CNI plugin then leaks that pod's NAT rule and chain. Leaked rules
slow down every later call, so the failures snowball: a sandbox lost at each
CronJob burst, and now and then a pod with no working network (the sentinel's
HTTP probes all `000` while the site is up).

CronJob minutes: so that no two pods start together, each CronJob runs on
minutes of its own: `image-update` at :02, :07, ... (every 5 min),
`idle-sweep` at :04, :14, ... (every 10), `health-sentinel` at :08, :23,
:38, :53. The other namespaces' CronJobs use :00, :15, :20, :30 and :45; keep
new CronJobs off all of these.

To remove leaked rules, on the minikube host (dry run first; it keeps a backup
in the node and does nothing while a pod is starting):
```
deployment/cni-nat-prune.sh            # counts only
deployment/cni-nat-prune.sh --apply
```
Run it daily from the host's crontab as a safety net (see the script's header).

#### Storage
The server and the executors read and write the same tree (`STORAGE=/mnt/storage`
in both pods). Two backends, picked at deploy time:

- **hostPath (default)**: both pods mount the node directory `/data/nfs`
  directly (`server.yml`, `executor.yml`). Single-node clusters only: every pod
  must run on the node that holds the directory. The name `nfs` is historical
  and kept so that switching backends never moves a file.
- **NFS (opt-in, `deployment/components/nfs`)**: an in-cluster NFS server
  exports that same `/data/nfs`, and both pods mount it over NFS. Needed once
  server and executors can land on different nodes. The component also brings
  back the daily server rollout (see "Daily rollout" below).

Select NFS either for one deploy, or permanently by uncommenting `components:`
in `deployment/kustomization.yaml` (not both: the resources would be
duplicated):
```
scripts/deploy.sh --storage nfs [--dry-run] [host]
```

hostPath is the default because on a single node NFS is a loopback: the node
kernel is at the same time the NFS client and the NFS server, the likely cause
of the stalls the daily rollout worked around (uploads accepted, nothing
reaching the share until the server pod was restarted). On top of that every
`stat`/`open`/listing paid a network round trip on a `sync` export; with
hostPath they are plain local filesystem calls.

The directory is never created by Kubernetes (`type: Directory`): a missing
`/data/nfs` keeps the pods in `ContainerCreating` rather than handing them an
empty folder. Create it once (see "Minikube") and keep it owned by UID 1000
(see "Non-root containers").

##### Migrating an existing cluster from NFS to hostPath
`kubectl apply -k` creates and updates, it never deletes, so the NFS objects
are removed by hand, **after** no pod mounts the share any more (a pod whose
NFS server is gone hangs in `Terminating`).

1. Pick a quiet moment: no exam being processed (`kubectl get pods` shows no
   running `job-executor-*`). Running executors keep their NFS mount until
   they finish; new ones get the hostPath.
2. Check the ownership (both commands should print `1000` and `0`):
   ```
   minikube ssh -- "stat -c %u /data/nfs; sudo find /data/nfs -xdev ! -uid 1000 | wc -l"
   ```
3. Preview, then apply. The storage part of the diff is the `server`
   Deployment and the `job-executor` ScaledJob (volume `nfs-storage` becomes
   the hostPath `storage`) and `rmn-config` (its `nfs-ip` and `node-cidr` keys
   go away); anything else is another change not applied yet:
   ```
   kubectl kustomize deployment/ | kubectl diff -f -
   kubectl apply -k deployment/
   kubectl rollout status deployment/server
   ```
4. Check that the new server pod writes on the node directory: the first
   command prints `ext2/ext3` (a local ext4) and not `nfs`, and a file created
   in the pod shows up on the node:
   ```
   kubectl exec deploy/server -- stat -f -c %T /mnt/storage
   kubectl exec deploy/server -- touch /mnt/storage/.hostpath-check
   minikube ssh -- ls -ln /data/nfs/.hostpath-check
   kubectl exec deploy/server -- rm /mnt/storage/.hostpath-check
   ```
   Then upload an exam from the web application and let it finish.
5. Once no pod mounts NFS any more (`minikube ssh -- mount -t nfs4` prints
   nothing), delete the NFS server and the daily rollout:
   ```
   kubectl delete rc/nfs svc/nfs networkpolicy/nfs-server
   kubectl delete cronjob/daily-rollout serviceaccount/cron role/cron-rollout rolebinding/cron-rollout
   ```

Going back (to NFS, or rolling this change back) is the same in reverse:
`scripts/deploy.sh --storage nfs` recreates the NFS server, the daily rollout
and the NFS mounts, and it keeps the Service on the same `nfs-ip`. The files
stay where they are in both directions.

##### NFS server hardening
The in-cluster NFS server must run privileged, so `deployment/components/nfs/nfs.yml` limits its
blast radius: the image is pinned by digest, the Service is `ClusterIP` only (no
NodePort), a `NetworkPolicy` allows only TCP/2049 from the node network and no
egress at all, and the pod refuses to share a node with any other pod labelled
`rmn.polymtl.ca/privileged=true` (label your other privileged workloads that
way). Two things to set up per cluster:

- `node-cidr` in `deployment/components/nfs/kustomization.yaml` **must** be your node network
  (`kubectl get nodes -o wide`); the kubelet mounts NFS from the node, so this is
  the only legitimate source. The default is minikube's `192.168.49.0/24`.
- The policy is enforced only by a CNI with NetworkPolicy support (see
  "NetworkPolicy needs a CNI that enforces it" below).
- Optional: label a dedicated node `rmn.polymtl.ca/nfs-node=true`; the pod
  prefers it. Turn the preference into a requirement (and taint the node) once
  you have such a node.

##### NetworkPolicy needs a CNI that enforces it
The CNI (Container Network Interface) plugin is what gives pods their network.
Kubernetes only *stores* `NetworkPolicy` objects; enforcing them is the CNI's
job, and only some plugins do it (calico, cilium, ...). A cluster without one
accepts the object and silently ignores it. To check yours:
```
kubectl get pods -n kube-system -o name | grep -iE 'calico|cilium|kindnet|flannel|weave'
```
No match means none of the usual policy engines is installed (if you run
another one, check its own docs). **The production minikube has none of them**
(docker driver, no CNI DaemonSet in `kube-system`, checked 2026-09-04): the
`nfs-server` policy is a no-op there, so any pod can still reach the NFS server
on any port and the NFS pod can open outbound connections. The other NFS
measures (ClusterIP only, digest-pinned image, node isolation) do apply, so this
is an accepted residual risk, not a broken deployment.

Do not switch the CNI on a running single-node minikube: it is disruptive and
easy to get wrong. Fix it when the cluster is recreated, ideally together with
the Kubernetes upgrade (1.26 is out of support): `minikube start --cni=calico`
then `kubectl apply -k deployment/`, and verify enforcement once from a pod
(the server image has no `nc`, Python is enough). Pods are not in the node
CIDR, so the connection must be refused while the kubelet's mounts still work:
```
kubectl exec deploy/server -- python3 -c "import socket; s = socket.socket(); s.settimeout(3); \
  print('blocked: policy enforced' if s.connect_ex(('$(kubectl get svc nfs -o jsonpath='{.spec.clusterIP}')', 2049)) else 'OPEN: policy NOT enforced')"
```

##### The NFS service IP (`nfs-ip`)
The kubelet mounts NFS volumes from the node and does not use cluster DNS, so
the NFS mounts of the server and the executor must give the NFS server as an
**IP**, not as the `nfs` Service name. `deployment/components/nfs/kustomization.yaml`
therefore pins the Service's `clusterIP` and injects the same value into both
mounts (`rmn-nfs.nfs-ip`, default
`10.105.99.184`). It is an arbitrary address you choose, with two constraints:

- inside the cluster's service range: `kubectl get pod -n kube-system -l
  component=kube-apiserver -o jsonpath='{.items[0].spec.containers[0].command}'
  | tr , '\n' | grep service-cluster-ip-range` (minikube: `10.96.0.0/12`);
- not already taken: `kubectl get svc -A -o custom-columns=NS:.metadata.namespace,NAME:.metadata.name,IP:.spec.clusterIP`.

On an existing cluster keep the value the `nfs` Service already has
(`kubectl get svc nfs -o jsonpath='{.spec.clusterIP}'`): a Service's clusterIP
is immutable, so changing it means deleting and recreating the Service, and
every pod mounting the old address must be rolled.

#### Non-root containers
No application container runs as root. The `server`, `executor` and `socketio`
images create a `rmn` user (UID/GID 1000) and switch to it; the webapp uses
`nginxinc/nginx-unprivileged` (nginx user, port 8080 behind a Service on 80).
The Deployments pin this with `runAsNonRoot`, `runAsUser: 1000`, no privilege
escalation and all capabilities dropped. Only the NFS server (privileged by
necessity, NFS storage only, see above) is exempt.

`server` and `executor` share UID 1000 because they read and write the same
storage, and Kubernetes applies `fsGroup` neither to hostPath nor to NFS
volumes. **When upgrading a cluster whose share was written by the old
root-running images, chown it once before rolling the new images**, otherwise
they cannot overwrite or delete the existing files:
```
minikube ssh -- sudo chown -R 1000:1000 /data/nfs
```
The same applies to files copied onto the share by hand.

#### Hardening defaults
- **Login tokens expire** after `TOKEN_TTL_DAYS` (default 30) days. The server
  creates a Mongo TTL index on `tokens.creation_time` at start-up and, like the
  socketIO server, also rejects any token older than the TTL (tokens without a
  timestamp count as expired). Set the variable on both `server` and `socketio`
  to change it; `0` disables expiry. `/admin/delete/tokens` still works for a
  forced logout.
- **Request bodies are capped** at `MAX_UPLOAD_GB` (default 5, matching the
  Ingress `proxy-body-size`); larger uploads get a JSON 413. Uploads stream to
  the share in one copy, and the gunicorn worker timeout (`GUNICORN_CMD_ARGS`,
  1800 s) and the Ingress `proxy-read-timeout` are sized for a 5 GB upload.
  Note the node needs about twice the upload size free on disk while a request
  is in flight (ingress buffer + the multipart spool file).
- **Security headers** come from the front nginx (`security_headers`, including
  the nonce-based CSP); the webapp image and the Flask API add the safe subset
  themselves so they hold without it.
- **Services are `ClusterIP`**: `server`, `socketio` and `webapp` are only
  reachable through the Ingress (they used to be `NodePort`, i.e. exposed on the
  node's external interface, bypassing the login rate limit).
- **Resource requests/limits** are set on every workload (memory limits only,
  no CPU throttling). The executor's `MAX_RAM_GB` must stay below its memory
  limit in `executor.yml`.
- **Dependencies**: `.github/dependabot.yml` opens one grouped update PR per
  ecosystem each month (pip across the three Python services, npm, Dockerfiles,
  docker-compose, actions); the `dependency-audit` workflow posts a pip-audit /
  npm audit report on PRs touching a manifest and every Monday. Merge
  Dependabot's PR itself once CI is green rather than re-creating the bumps by
  hand: Dependabot re-scans every manifest right after a push to `main` that
  touches one, and any version still newer than the pins comes back as a new
  PR. To leave a package out of a group, add an `ignore` rule with the reason
  and comment `@dependabot recreate` on the PR; closing a grouped PR suppresses
  nothing.
- **Images** are built only on demand (Actions minutes): manually from the
  Actions tab ("Publish All Docker images", uncheck "Push images" to only
  build), on a `v*` tag (published), or on a pull request by adding the
  `build-images` label, which builds the images the PR touches without
  publishing. Remove and re-add the label to rebuild after new commits.

#### Persistent volumes
The node directories `/data/nfs` (storage) and `/data/mongo` must survive a restart of the node: with minikube, keep them under a persistent path such as `/data` (see the [minikube docs](https://minikube.sigs.k8s.io/docs/handbook/persistent_volumes/)) or under a folder mounted from the host.

With NFS storage, the share can also be reached from outside the cluster:
```
kubectl port-forward <nfs pod> :2049
```

You will have an output like this one:
```
Forwarding from 127.0.0.1:42349 -> 2049
Forwarding from [::1]:42349 -> 2049
```

Then, mount the nfs volume:
```
sudo mount -t nfs -o port=42349 127.0.0.1:/ /your/host/path/folder
```

To mount a volume into minikube, open a port (here 35475) for 192.168.49.2 (minikube ip) with:
```
sudo ufw allow from 192.168.49.2 to any port 35475
```
Then, mount the volume into minikube:
```
minikube mount --port=35475 ./k8s_storage:/mnt/k8s_storage
```

##### Daily rollout (NFS storage only)
The NFS mount may hang from time to time, so the nfs component rolls the server out every day: `deployment/components/nfs/daily-rollout.yml` carries the CronJob, the `cron` ServiceAccount and a Role that only allows patching the `server` Deployment. hostPath storage does not need it. Older clusters bound that ServiceAccount to the cluster-wide `edit` role by hand; drop that binding:
```
kubectl delete clusterrolebinding cron --ignore-not-found
```

### Admin commands

They need to be run locally on the server (depending on nginx/ingress configuration).

Every `/admin/*` endpoint requires the shared operator secret `ADMIN_API_KEY`,
passed in the `X-Admin-Key` request header. Set the secret in the server
environment first; if it is unset the admin endpoints are disabled (fail closed).
(An `admin_key` form field or `?admin_key=...` query string is also accepted as a
fallback, but prefer the header: query-string and form secrets tend to be
captured in access logs, browser history and Referer headers.)

```
# docker compose: ADMIN_API_KEY comes from the gitignored .env next to
# docker-compose.yml (see "Secrets"); export it in your shell from there.
export ADMIN_API_KEY=$(grep '^ADMIN_API_KEY=' .env | cut -d= -f2-)

# kubernetes: the server reads rmn-secrets/admin-api-key (see "Secrets");
# export the same value in the shell you run the commands from.
export ADMIN_API_KEY=$(kubectl get secret rmn-secrets -o jsonpath="{.data['admin-api-key']}" | base64 -d)
```

In the examples below, `$ADMIN_API_KEY` is the value exported above.
`./minikube-helper.sh -r` does this itself before creating an executor pod.
(A standalone `admin-api-key` Secret from older versions is no longer read by
anything and can be deleted: `kubectl delete secret admin-api-key`.)

##### Create a user
Role is "Utilisateur", "Gestionnaire" or "Administrateur"; passwords need 8 to 32
characters (letters, digits and `! @ # $ % ^ & * . ? _ -`). The three roles:

- **Utilisateur** corrects their own tasks.
- **Gestionnaire** also creates Utilisateurs and Gestionnaires, and lists and
  resets the passwords of the accounts they manage: the ones they created and
  the ones an Administrateur gave them (`POST /api/users/managers`).
- **Administrateur** does all of that for every account, creates
  Administrateurs and can take the role of any user.

An account created from the webapp, or whose password was reset, must choose a
new password at its next login: until then the server only accepts the
password change. An account created with this operator route keeps the
password given here.
```
curl -X POST -H "Content-Type:multipart/form-data" -H "X-Admin-Key: $ADMIN_API_KEY" --form "username=admin" --form "password=testtest" --form "role=Administrateur" http://localhost/api/admin/signup
```

##### Get all users
```
curl -X POST -H "Content-Type:multipart/form-data" -H "X-Admin-Key: $ADMIN_API_KEY" http://localhost/api/admin/users
```

##### Change user password
Change a user's password without knowing the old one:
```
curl -X POST -H "Content-Type:multipart/form-data" -H "X-Admin-Key: $ADMIN_API_KEY" --form "username=admin" --form "new_password=testtest" http://localhost/api/admin/change_password
```

##### Delete user
Delete all data related to the given user as well as the user account itself:
```
curl -X POST -H "Content-Type:multipart/form-data" -H "X-Admin-Key: $ADMIN_API_KEY" --form "username=admin" http://localhost/api/admin/delete/user
```

##### Delete old tokens
"username" or "user_id" and "n_days_old" are optional. All tokens that are more than "n_days_old" days old are deleted:
```
curl -X POST -H "Content-Type:multipart/form-data" -H "X-Admin-Key: $ADMIN_API_KEY" --form "username=admin" --form "n_days_old=5" http://localhost/api/admin/delete/tokens
```

##### Delete old jobs
"username" or "user_id" is optional. All jobs that are more than "n_days_old" days old are deleted:
```
curl -X POST -H "Content-Type:multipart/form-data" -H "X-Admin-Key: $ADMIN_API_KEY" --form "username=admin" --form "n_days_old=5" http://localhost/api/admin/delete/jobs
```

##### Add default template
"user_id" is required. It will add the default templates defined on the server default_templates folder:
```
curl -X POST -H "Content-Type:multipart/form-data" -H "X-Admin-Key: $ADMIN_API_KEY" --form "user_id=admin" http://localhost/api/admin/template
```

##### Clean the storage share
Report (and optionally delete) the files and folders that no row of the
database owns any more: jobs deleted while the share was unreachable, uploads
interrupted mid-write, and so on. `dry_run` defaults to true, so the call
below only reports; `min_age_hours` (default 24) skips anything touched more
recently, which is what keeps the sweep from racing an upload in progress;
`include_strays=true` also deletes paths that sit under a job prefix without
matching the layout. `numbers/`, the shared digit corpus, is never swept: no
row owns it.

The report also lists, under `empty_jobs`, the jobs none of whose files are
left on the share (queued more than `min_age_hours` ago): they can no longer
be opened, corrected or downloaded. `include_empty_jobs=true` (with
`dry_run=false`) deletes them like `/job/delete` does: every row of the job in
`eval_jobs`, `job_documents`, `job_questions`, `jobs_output` and `versions`,
and its queued tasks.
```
curl -X POST -H "Content-Type:multipart/form-data" -H "X-Admin-Key: $ADMIN_API_KEY" http://localhost/api/admin/storage/clean
curl -X POST -H "Content-Type:multipart/form-data" -H "X-Admin-Key: $ADMIN_API_KEY" --form "dry_run=false" http://localhost/api/admin/storage/clean
```
`scripts/clean-storage.sh` wraps both calls, formats the report with `jq` and
asks for confirmation before deleting:
```
scripts/clean-storage.sh                 # dry run
scripts/clean-storage.sh --delete        # after reading the dry run
scripts/clean-storage.sh --delete --include-empty-jobs   # also the empty jobs
```
`usage=true` adds a `usage` block: bytes and file count of the files older
than 0, 30, 90, 180 and 365 days (by modification time, whole share, `numbers/`
included) and the used/free space of the filesystem. It walks every file, so it
is off by default.

The `storage-report` CronJob (`deployment/storage-report.yml`) runs
`deployment/storage-report.sh` at 07:00 UTC on the 1st of every month. It asks
for a dry run with `usage=true` and `min_age_hours=720` over the in-cluster
Service, and posts to the Slack channel the disk usage by age, followed by the
orphans, strays, imageless template rows and jobs without any file, if any. **It never deletes**: the
share should hold no orphans, so a finding is a bug to look at first; delete
by hand afterwards with `scripts/clean-storage.sh --min-age-hours 720 --delete`.
A run that cannot reach the server or Slack fails its Job, which the health
sentinel then reports. Run it now with
`kubectl create job --from=cronjob/storage-report storage-report-manual`.

##### Create an executor pod
It will add an empty job in the redis queue to trigger the creation of an executor pod.
```
curl -H "X-Admin-Key: $ADMIN_API_KEY" http://localhost/api/admin/executor
```
