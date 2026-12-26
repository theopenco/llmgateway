/**
 * Deployments in regions no key of the platform is known to reach. `chat.ts` drops them from the model
 * (`filterRegionsByAvailableKeys`), and yet goes on with one the caller named by provider and region: it knows nothing
 * of the mapping then, and the provider is asked for the model by the gateway's own name.
 */
const bare = new WeakSet();

/** What `chat.ts` still knows of `mapping`. */
export function strip(model, { providerId, region }) {
	const mapping = { providerId, externalId: model.id, region };
	bare.add(mapping);
	return mapping;
}

export const isBare = (mapping) => bare.has(mapping);

/** The mapping `chat.ts` gives to `prepareRequestBody`, which looks for one itself when there is none. */
export const resolved = (mapping) => (isBare(mapping) ? undefined : mapping);

/** Stands for a region nobody has heard of in what is exported of a [[strip]]ped mapping. */
export const SOMEWHERE = "the-probed-region";
