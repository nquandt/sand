// @sand/entra: the check of Entra access tokens, shared by the sand control plane and other services.
// No DOM, no service internals: it depends on jose only.
export * from "./verify.ts";
