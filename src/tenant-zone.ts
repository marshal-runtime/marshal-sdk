/** A trigger zone that means "the tenant's own": absent, "tenant", or "brand" (the routine file's wording for Marley). */
export function isTenantZone(zone: string | undefined): boolean {
  return zone === undefined || zone === "" || zone === "tenant" || zone === "brand";
}
