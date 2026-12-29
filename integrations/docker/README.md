# Disposable Trace workers

Build a pinned local image with Node 22 or later, Git, GNU tar and Trace. Use a trusted base and inspect its dependencies. The included Dockerfile takes a locally packed release. Run from the repository root in a POSIX shell.

```sh
npm run build
npm pack --pack-destination integrations/docker
# Use this build's exact filename.
mv "integrations/docker/dhaxor-open-context-$(node -p 'require("./package.json").version').tgz" integrations/docker/trace.tgz
docker build -t trace-worker:local integrations/docker
docker image inspect trace-worker:local --format '{{.Id}}'
```

Supply that complete image ID as `--image sha256:…`. From a separate trusted project, check the clean input list with `oce sandbox --name review-one --image sha256:… --json`. Only regular files from HEAD are eligible. Ignored but already tracked content can be included. Trace filters common credential paths, links, dotfiles used by agents, dependency folders and local state. Inspect the file list yourself. No content scanner guarantees a secret-free repository.

Run again with the same options and `--approve` followed by the displayed digest. The CLI rechecks the approved tree, file set, image ID and network choice before using the local engine socket. The [Docker run](https://docs.docker.com/reference/cli/docker/container/run/) configuration uses a read-only root filesystem, unprivileged UID 1000, no host mounts, dropped capabilities and temporary writable /work and /tmp. The container limit is 4 GiB of memory and two CPUs. Projects with local or managed policy files require a separately managed worker.

No network is enabled by default. Use a model running inside the container, or include `--model-container` and a trusted, dedicated local model container in the original review. That option **shares the named container's entire network namespace**, including its egress and loopback services. Use an isolated sidecar without published ports. Keep credentials out of the image, check commands and project. Applications needing dependencies must have an offline cache or use a separately provisioned worker.

Use the printed ID as `CONTAINER` and save the base commit as `BASE`. The worker commands use [Docker exec](https://docs.docker.com/reference/cli/docker/container/exec/) on the local daemon.

```sh
oce worker start --container "$CONTAINER" -w /work/repo --model qwen2.5-coder:7b --check 'node --test'
oce worker connect --container "$CONTAINER" -w /work/repo
```

Disconnecting leaves the worker running. After reviewing and landing the chosen changes into the container's main checkout, export the patch into a new local file. Use a shell that preserves binary output. Check the diff before applying it in the original project.

```sh
( set -C; docker exec "$CONTAINER" git -C /work/repo diff --binary --no-ext-diff "$BASE" HEAD > reviewed.patch )
git apply --check reviewed.patch
```

After preserving needed results, `oce worker stop --container "$CONTAINER" -w /work/repo` ends Studio. **Stopping the container itself discards all sandbox data.** Run `docker stop "$CONTAINER"` only when done with the copy.
