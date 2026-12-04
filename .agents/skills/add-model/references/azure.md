# Azure deployments

An `azure` mapping serves only once the model is deployed in the Foundry
resource (ai.azure.com → Build → Models → Deploy). The gateway sends
`externalId` as the deployment name, so name the deployment exactly the
mapping's `externalId`. Use Global Standard, which has the highest limits.

Deployments are often created far below their allowed limit (10K TPM is
common). For every deployment: Edit, raise the Tokens per Minute slider (Requests
per Minute for image models), Save. The maximum shown after the `/` is the
subscription's quota for the model in that region (Operate → Quota), shared by
all its deployments: give a sole deployment the maximum, split it by need across
several, and lower another deployment's allocation to free quota. Once
a model shows 100% allocated there, more capacity needs a Request quota
submission to Microsoft or a resource in another subscription, which has its own
quota.
