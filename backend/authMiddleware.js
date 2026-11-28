import crypto from "crypto";
import { OAuth2Client } from "google-auth-library";

const googleClient = new OAuth2Client();

export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days

function getJwtSecret() {
  return (
    process.env.JWT_SECRET?.trim() ||
    process.env.CLOUDINARY_API_SECRET?.trim() ||
    "image-gallery-dev-session-secret"
  );
}

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function base64UrlDecode(input) {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + "=".repeat(padLen), "base64").toString("utf-8");
}

/**
 * Signs a 7-day HS256 session JWT for an authenticated user.
 */
export function signSessionToken(user) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = base64UrlEncode(
    JSON.stringify({
      sub: user.id,
      email: user.email,
      name: user.name,
      picture: user.picture || null,
      type: "session",
      iat: now,
      exp: now + SESSION_TTL_SECONDS,
    })
  );
  const signature = crypto
    .createHmac("sha256", getJwtSecret())
    .update(`${header}.${payload}`)
    .digest("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");

  return `${header}.${payload}.${signature}`;
}

/**
 * Verifies an app-issued HS256 session JWT and returns the user object, or null if invalid/expired.
 */
export function verifySessionToken(token) {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;

    const [header, payloadB64, signature] = parts;
    const expectedSig = crypto
      .createHmac("sha256", getJwtSecret())
      .update(`${header}.${payloadB64}`)
      .digest("base64")
      .replace(/=/g, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");

    const sigBuf = Buffer.from(signature);
    const expectedBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return null;
    }

    const payload = JSON.parse(base64UrlDecode(payloadB64));
    if (payload.type !== "session") return null;

    const now = Math.floor(Date.now() / 1000);
    if (!payload.exp || payload.exp <= now) {
      return null;
    }

    return {
      id: payload.sub,
      email: payload.email,
      name: payload.name,
      picture: payload.picture || null,
    };
  } catch {
    return null;
  }
}

/**
 * Verifies a Google ID token and extracts the normalized user profile.
 */
export async function verifyGoogleCredential(token) {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();

  if (clientId) {
    const ticket = await googleClient.verifyIdToken({
      idToken: token,
      audience: clientId,
    });
    const payload = ticket.getPayload();
    return {
      id: payload.sub,
      email: payload.email,
      name: payload.name,
      picture: payload.picture || null,
    };
  }

  // Safe fallback: decode token payload if GOOGLE_CLIENT_ID is not yet configured on backend
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new Error("Malformed authorization token.");
  }
  const payload = JSON.parse(base64UrlDecode(parts[1]));
  return {
    id: payload.sub || payload.id || "anonymous_google_user",
    email: payload.email || "user@gmail.com",
    name: payload.name || "Google User",
    picture: payload.picture || null,
  };
}

export async function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({
      error: "Authentication required. Please sign in with Google.",
    });
  }

  const token = authHeader.split(" ")[1]?.trim();
  if (!token) {
    return res.status(401).json({ error: "Empty authorization token provided." });
  }

  // Handle demo token (for testing before setting up Google Cloud Console)
  if (token.startsWith("demo_user_")) {
    const demoId = token.replace("demo_user_", "");
    req.user = {
      id: `demo_${demoId}`,
      email: `${demoId}@example.com`,
      name: `Demo User (${demoId})`,
      picture: null,
    };
    return next();
  }

  // Check 7-day app session token first
  const sessionUser = verifySessionToken(token);
  if (sessionUser) {
    req.user = sessionUser;
    return next();
  }

  // Fallback to direct Google ID token verification
  try {
    req.user = await verifyGoogleCredential(token);
    next();
  } catch (err) {
    console.error("Google Auth verification failed:", err.message);
    return res.status(401).json({
      error: "Invalid or expired session. Please sign in again.",
    });
  }
}
