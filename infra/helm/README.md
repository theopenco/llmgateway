# LLM Gateway Helm Chart

This is the Helm chart for LLM Gateway. It is used to deploy LLM Gateway on a Kubernetes cluster.

The chart is published as an OCI artifact to GitHub Container Registry on every release.

## Installation

```bash
helm install llmgateway oci://ghcr.io/theopenco/charts/llmgateway \
  --set auth.authSecret="$(openssl rand -base64 32)" \
  --set auth.gatewayApiKeyHashSecret="$(openssl rand -base64 32)" \
  --set postgresql.password="$(openssl rand -base64 32)" \
  --set redis.password="$(openssl rand -base64 32)" \
  --set storageRedis.password="$(openssl rand -base64 32)"
```

The chart has no default secrets: it refuses to render while one is empty or a placeholder. See the [Kubernetes guide](https://docs.llmgateway.io/self-host/kubernetes) for `existingSecret`, network access and upgrades.

This installs the latest published version. To pin to a specific release, append `--version <version>` (matching a published release tag without the `v` prefix, e.g. `1.2.3`). Available versions are listed at https://github.com/theopenco/llmgateway/pkgs/container/charts%2Fllmgateway.

## Local development

To install directly from a checkout of this repository, put the secrets above in a [`values.yaml`](https://docs.llmgateway.io/self-host/kubernetes#configure-with-values) of your own:

```bash
helm install llmgateway ./infra/helm/llmgateway -f values.yaml
```
