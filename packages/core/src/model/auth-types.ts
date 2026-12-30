import type { KeyValue } from '@testpion/shared';

/**
 * The auth a request, folder or collection can carry (what `AuthConfig.type` can be). In its own file so the model's
 * main file stays small; `model/types.ts` re-exports it.
 */
export type AuthConfig =
  | { type: 'none' }
  | { type: 'inherit' }
  | { type: 'apiKey'; key: string; value: string; in: 'header' | 'query' }
  | { type: 'basic'; username: string; password: string }
  | { type: 'bearer'; token: string; prefix?: string }
  | {
      type: 'jwt';
      secret: string;
      algorithm?: 'HS256' | 'HS384' | 'HS512';
      /** JSON payload (templated). `iat`/`exp` are added when `expiresInSec` is set. */
      payload: string;
      expiresInSec?: number;
      prefix?: string;
    }
  | {
      type: 'oauth2';
      /** device_code (RFC 8628): a code is shown, the person approves it in a browser on any device, the token URL is asked until they did. */
      /** token-exchange (RFC 8693): `subjectToken` is given to the token URL and another token comes back. */
      grantType: 'client_credentials' | 'password' | 'authorization_code' | 'device_code' | 'token-exchange';
      /** May be empty when `issuer` is given: the address is then read from the provider's discovery document. */
      tokenUrl: string;
      /** The provider's issuer, e.g. https://login.example.com/realms/shop: the token, authorization and device URLs left empty are read from its /.well-known/openid-configuration. */
      issuer?: string;
      /** Device authorization URL (device_code grant). */
      deviceUrl?: string;
      authUrl?: string;
      clientId: string;
      clientSecret?: string;
      scope?: string;
      audience?: string;
      username?: string;
      password?: string;
      usePkce?: boolean;
      redirectPort?: number;
      /** Callback URL registered with the provider, e.g. http://localhost:8080/oauth/callback (a loopback address). Default: http://127.0.0.1:<any port>/callback */
      redirectUri?: string;
      /** How the client id and secret are sent to the token URL: in the form body (default) or as an HTTP Basic header. */
      /**
       * How the client says who it is at the token URL: id and secret in the form body (default), as an HTTP Basic header, or
       * with a signed assertion instead of a secret (private_key_jwt, RFC 7523: `privateKey` signs it).
       */
      clientAuth?: 'body' | 'header' | 'private_key_jwt';
      /** private_key_jwt: the client's private key, PEM or JWK (keep it in a secret variable). RSA signs RS256, EC ES256/384/512, Ed25519 EdDSA. */
      privateKey?: string;
      /** private_key_jwt: the key's id (`kid`), when the provider has more than one key of this client. */
      keyId?: string;
      /** DPoP (RFC 9449): the token is bound to a key, and every request carries a proof signed with it (the DPoP header). */
      dpop?: boolean;
      /** DPoP: the client's private key, PEM or JWK (a secret variable). Empty: a key is made for the session. */
      dpopKey?: string;
      /** token-exchange: the token that is exchanged, and what it is (access_token, id_token, refresh_token, jwt, saml2 or a URN; default access_token). */
      subjectToken?: string;
      subjectTokenType?: string;
      /** token-exchange: the token of the party that acts for the subject (delegation). */
      actorToken?: string;
      actorTokenType?: string;
      /** token-exchange: the address of the API the new token is for, and the kind of token wanted. */
      resource?: string;
      requestedTokenType?: string;
    }
  | { type: 'headers'; headers: KeyValue[] }
  /** HTTP Digest (RFC 7616): the first request gets the server's challenge, the second answers it. */
  | { type: 'digest'; username: string; password: string }
  /** AWS Signature Version 4 (API Gateway, S3, Lambda URLs, any AWS API). */
  | { type: 'awsv4'; accessKey: string; secretKey: string; sessionToken?: string; region: string; service: string }
  /** OAuth 1.0a (RFC 5849), signed per request. */
  | { type: 'oauth1'; consumerKey: string; consumerSecret: string; token?: string; tokenSecret?: string; signatureMethod?: 'HMAC-SHA1' | 'HMAC-SHA256' | 'PLAINTEXT'; realm?: string; addTo?: 'header' | 'query' }
  /** Windows NTLM (v2): a three-message handshake on one connection (IIS, Exchange, SharePoint, many corporate proxies). */
  | { type: 'ntlm'; username: string; password: string; domain?: string; workstation?: string }
  /** Kerberos (Negotiate, RFC 4559) as the person who is signed in to the domain (or ran kinit): nothing to fill in. */
  | { type: 'kerberos' }
  /** Hawk (HTTP holder-of-key): a MAC over the method, host, path and (optionally) the payload. */
  | { type: 'hawk'; id: string; key: string; algorithm?: 'sha256' | 'sha1'; ext?: string; app?: string; dlg?: string; includePayloadHash?: boolean }
  /** Akamai EdgeGrid (EG1-HMAC-SHA256): the client token, access token and client secret of an API client. */
  | { type: 'edgegrid'; clientToken: string; clientSecret: string; accessToken: string; headersToSign?: string; maxBodySize?: number }
  /** HTTP Message Signatures (RFC 9421) with Content-Digest: the named parts of the request, signed with a private key or a shared secret. */
  | {
      type: 'httpsig';
      /** Which key signed (`keyid`). Empty: the thumbprint of the public key (RFC 7638); none for a shared secret. */
      keyId?: string;
      /** Empty: what the key is made for (Ed25519, ECDSA P-256 / P-384, RSA-PSS). */
      algorithm?: 'ed25519' | 'ecdsa-p256-sha256' | 'ecdsa-p384-sha384' | 'rsa-pss-sha512' | 'rsa-v1_5-sha256' | 'hmac-sha256';
      /** PEM or JWK (keep it in a secret variable). */
      privateKey?: string;
      /** hmac-sha256: the shared secret, as text or as Base64. */
      secret?: string;
      secretIsBase64?: boolean;
      /** What is signed: `@method, @authority, @path, content-type, @query-param;name="page"`. Default: `@method, @target-uri`. */
      components?: string;
      /** The digest of the body, sent as Content-Digest and signed with the rest (default sha-256). */
      digest?: 'sha-256' | 'sha-512' | 'none';
      /** The name of the signature in both headers (default sig1). */
      label?: string;
      expiresInSec?: number;
      nonce?: boolean;
      tag?: string;
      /** Name the algorithm in the signature (`alg`). */
      includeAlg?: boolean;
    };

/** How a remote MCP server is signed in to (protocols/mcp/oauth.ts). All of it is optional: the server says where to sign in and most register the client by themselves. */
export interface McpOAuthConfig {
  /** `browser` (default): a person signs in once, the token is kept and renewed. `client-credentials`: no person, for a pipeline. */
  grant?: 'browser' | 'client-credentials';
  /** The client registered with the authorization server, when it registers none by itself. */
  clientId?: string;
  /** From a {{secret variable}}. Needs `issuer`. */
  clientSecret?: string;
  /** The address of the authorization server the client belongs to: the id and secret go nowhere else. */
  issuer?: string;
  /** The scopes to ask for (default: what the server names). */
  scope?: string;
  /** The callback registered with the authorization server, a loopback address with its port (default: a free port). */
  redirectUri?: string;
}
