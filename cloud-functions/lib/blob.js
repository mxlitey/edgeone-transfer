import { getStore } from "@edgeone/pages-blob";

export function getBlobStore(env) {
  const name = env.BLOB_STORE_NAME || "transfers";
  return getStore(name);
}
