#!/usr/bin/env bash
set -euo pipefail

revision="${GITHUB_SHA:-$(git rev-parse HEAD)}"
image="${DOCKER_IMAGE:-hyperion-backend:pr-check}"

docker build \
  --build-arg "SOURCE_REVISION=${revision}" \
  --tag "${image}" \
  .

revision_metadata="$(docker image inspect "${image}" --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}')"
entrypoint="$(docker image inspect "${image}" --format '{{ json .Config.Entrypoint }}')"
cmd="$(docker image inspect "${image}" --format '{{ json .Config.Cmd }}')"

if [[ "${revision_metadata}" != "${revision}" ]]; then
  printf 'Docker revision metadata mismatch: expected %s, got %s\n' "${revision}" "${revision_metadata}" >&2
  exit 1
fi
if [[ "${entrypoint}" == "null" || "${cmd}" == "null" ]]; then
  printf 'Docker image must record an entrypoint and service command\n' >&2
  exit 1
fi

docker run --rm \
  -e NODE_ENV=production \
  -e DATABASE_URL=postgres://offline:offline@127.0.0.1:1/offline \
  -e HYPERION_NETWORK=testnet \
  -e HYPERION_DEPLOYMENTS_FILE=./deployments/testnet.json \
  "${image}" \
  node dist/main.js --help >/tmp/hyperion-docker-help.txt

printf 'Docker metadata revision: %s\n' "${revision_metadata}"
printf 'Docker entrypoint: %s\n' "${entrypoint}"
printf 'Docker command: %s\n' "${cmd}"
