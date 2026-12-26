import { createRemoteJWKSet, jwtVerify } from 'jose';

type AccessConfig = { PILOT_ACCESS_ISSUER?: string; PILOT_ACCESS_AUDIENCE?: string };

export async function identifyOperator(request: Request, env: AccessConfig): Promise<string | null> {
  const accessIssuer = env.PILOT_ACCESS_ISSUER;
  const assertion = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!accessIssuer || !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(accessIssuer) ||
      !env.PILOT_ACCESS_AUDIENCE || !assertion) return null;
  try {
    const keys = createRemoteJWKSet(new URL(accessIssuer + '/cdn-cgi/access/certs'), { timeoutDuration: 3000 });
    const { payload } = await jwtVerify(assertion, keys, {
      issuer: accessIssuer, audience: env.PILOT_ACCESS_AUDIENCE, algorithms: ['RS256'],
      requiredClaims: ['exp', 'iat', 'sub'],
    });
    if (!payload.sub || payload.type !== 'app' || typeof payload.email !== 'string' || !payload.email) return null;
    return payload.sub;
  } catch {
    return null;
  }
}
