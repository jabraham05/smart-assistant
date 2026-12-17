import { NextRequest, NextResponse } from "next/server";
import { requestAuth } from "@/lib/authn/runtime";
import { getUserProfile } from "@/lib/profile-client";

// ID-0 step 3 (contract §3.3): the profile is the verified principal's. The
// userId query parameter is gone; one that's still sent is ignored.
export async function GET(req: NextRequest) {
  const auth = requestAuth(req);
  if (!auth) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  try {
    const profile = await getUserProfile(auth.principal);
    return NextResponse.json(profile);
  } catch (e) {
    console.error("failed to fetch user profile from agent-service:", e);
    return NextResponse.json({ error: "failed to reach agent-service" }, { status: 502 });
  }
}
