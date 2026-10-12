import { acquireMerchantAccountLock } from "./merchant-account-lock";

// Separate key namespace; shared by the queue worker and the manual retry route.
export function acquireListingPublishLock(listingId: string) {
  return acquireMerchantAccountLock({ merchantAccountId: `publish-listing:${listingId}` });
}
