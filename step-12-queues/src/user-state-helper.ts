// src/user-state-helper.ts
//
// Gets the signed-in user's UserState object. The name comes ONLY from the
// verified tenant context (company ID and user ID, set by the auth layer), via
// tenantObjectName from step 7: "org:<orgId>:user:<userId>".
//
// Why the name must never come from tool input: whoever can set the name can
// reach any object. If a tool took a user ID from the model or the caller, one
// user could read or change another user's draft and counter. Including the
// company ID means two companies that happen to use the same user ID still get
// different objects.

import { tenantObjectName, type TenantContext } from "./tenant";
import type { UserState } from "./user-state";

export function userStateName(tenant: TenantContext): string {
  return tenantObjectName(tenant, "user", tenant.userId);
}

export function userStateStub(
  env: { USER_STATE: DurableObjectNamespace<UserState> },
  tenant: TenantContext,
) {
  return env.USER_STATE.getByName(userStateName(tenant));
}
