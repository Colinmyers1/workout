import { localDev, vercelOidc, type AuthFn } from "eve/channels/auth";
import { eveChannel } from "eve/channels/eve";
import { verifyOwnerSession } from "../../lib/auth";

function ownerCookieAuth(): AuthFn<Request> {
  return async (request) => {
    const owner = await verifyOwnerSession(request.headers);
    if (!owner) {
      return null;
    }
    return {
      authenticator: "pathfit-owner-cookie",
      principalId: owner.userId,
      principalType: "user",
      attributes: {
        email: owner.email,
        name: owner.name,
      },
    };
  };
}

export default eveChannel({
  auth: [ownerCookieAuth(), vercelOidc(), localDev()],
});
