---
title: "Authentication"
description: "API key, Basic, Bearer, JWT, OAuth 1.0, OAuth 2.0 (client credentials, password, authorization code with PKCE, device code; issuer discovery, private key client authentication), AWS Signature v4, Digest, custom headers and mTLS."
---

# Authentication

::: tip In short
How to log in to an API: API keys, Basic, Bearer tokens, OAuth and more. Pick the type your API asks for, and keep real keys in secret variables.
:::

::: v-pre

| Type | Notes |
|---|---|
| API key | In a header or query parameter. |
| Basic | `Authorization: Basic …` |
| Bearer | Optional custom prefix. |
| JWT | Signed locally with HS256/384/512 from a JSON payload, with optional `exp`. |
| OAuth 2.0 | Client credentials, password, authorization code with PKCE, or device code ([more below](#oauth-2-0-issuer-device-code-and-a-private-key)). The authorization-code flow opens your browser and captures the redirect on `127.0.0.1`; set **Callback URL** to the redirect registered with the provider (a loopback URL such as `http://localhost:8080/callback`). **Client authentication** sends the client id and secret in the body or as a Basic header. The **Auth URL** must be an `http://` or `https://` address; nothing else is opened. Tokens are cached in memory, apart for each workspace session and each set of credentials (a changed secret or password asks for a new token); an expired one is renewed with its refresh token (no browser) when the provider gave one. **Forget tokens** drops the cached ones. |
| AWS Signature | AWS Signature Version 4 for API Gateway, S3, Lambda function URLs and any AWS API: access key, secret key, region, service name and, for temporary credentials, a session token. The request is signed when it is sent (after pre-request scripts), over the method, URL, headers and body; a file sent to S3 goes as `UNSIGNED-PAYLOAD`, which S3 accepts; for other services the file's bytes are signed (files up to 64 MB). |
| OAuth 1.0 | OAuth 1.0a (RFC 5849): consumer key and secret, access token and token secret, HMAC-SHA1 / HMAC-SHA256 / PLAINTEXT. Each request is signed when it is sent (method, URL, query and form fields) with a fresh nonce and timestamp; the parameters go in the `Authorization` header or the query string. |
| Digest | HTTP Digest (RFC 7616): TestPion sends the request, answers the server's `401` challenge and sends it again. MD5, SHA-256 and their `-sess` variants with `qop=auth`. A server that offers several schemes (Basic and Digest, say) is answered with its Digest challenge. |
| Custom headers | Any set of headers. |
| mTLS | Configured in request **Settings** (certificate, key, optional CA). |
| NTLM | Windows challenge-response (NTLMv2): user name, password, domain and workstation. A server that does not ask for NTLM gets the request as it is written, body included. |
| Kerberos | Single sign-on in a company network (the `Negotiate` scheme, also called SPNEGO or integrated Windows authentication). TestPion signs in as you: with your Windows domain account, or with the ticket of `kinit` on macOS and Linux. Nothing is filled in or stored. Every request gets its own ticket, made for the host in its URL (`HTTP/<host>`), so the URL needs the server's name and not an address; a redirect to another host gets none. The system's own `curl` makes the ticket, which takes some hundredths of a second per request: for load tests use another sign-in. Not available when TestPion runs as a shared server. When there is no ticket, the error says what the system answered. |
| Hawk | Hawk request signing: id, key and algorithm. |
| Akamai EdgeGrid | Akamai API signing: client token, client secret, access token and host. |
| Inherit | Uses the auth from the nearest folder or collection. The Authorization tab says which one and what it is (for example *Bearer token {{accessToken}}, from folder "Admin"*), with **Override** to give the request its own. |

## OAuth 2.0: issuer, device code, a private key, token exchange and DPoP {#oauth-2-0-issuer-device-code-and-a-private-key}

**Issuer instead of each URL.** Fill in **Issuer** (for example `https://login.example.com/realms/shop`) and leave the token URL empty: TestPion reads it, and the authorization and device URLs, from the provider's discovery document (`/.well-known/openid-configuration`, or RFC 8414's `/.well-known/oauth-authorization-server`). A URL you fill in yourself is used as it is. The document must name the same issuer, or its addresses are not used; it is read once and kept for an hour (**Forget tokens** drops it too).

**Device code** (RFC 8628) is for a sign-in a person approves in a browser, on this or another device, with no callback URL to register. TestPion asks the **Device authorization URL** for a code, shows the code and the address, and asks the token URL every few seconds until you approved. In the app the browser opens and a box shows the code; in a terminal the address and the code are printed on stderr (so `--json` output stays clean). The token is cached and renewed with its refresh token like the others. It cannot run on a load agent: nobody is there to approve.

The address TestPion opens in your browser (the authorization URL, the address of a device code) must be an `http` or `https` address. Anything else (a file, a network share, a link of another program) is refused with *Only http and https addresses are opened in the browser*: the address comes from the collection, and a collection can come from anyone.

**A private key instead of a client secret** (`private_key_jwt`, RFC 7523). Set **Client authentication** to *Sign with a private key (JWT)* and put the key in **Private key**: a PEM or a JWK, RSA (RS256), EC P-256/P-384/P-521 (ES256/384/512) or Ed25519 (EdDSA). Keep it in a secret variable (`{{clientPrivateKey}}`; a PEM on one line with `
` works). Each token request carries a new assertion signed for the token URL and valid for one minute; **Key ID** sets its `kid`. The key and the assertion are redacted like every other secret.

In a test file:

```yaml
auth:
  type: oauth2
  grantType: client_credentials
  issuer: https://login.example.com/realms/shop
  clientId: "{{clientId}}"
  clientAuth: private_key_jwt
  privateKey: "{{clientPrivateKey}}"
  keyId: key-2026
```

**Token exchange** (RFC 8693) turns one token into another: the token a user signed in with becomes a token for the next service, as an API gateway or a backend does. Choose the grant **Token exchange**, put the token in **Token to exchange** (usually a variable an earlier request filled) and say what it is; **Audience**, **Resource** and **Scope** say what the new token is for, and **Actor token** names the service acting for the user. The client id and secret go in the body or as a Basic header.

```yaml
auth:
  type: oauth2
  grantType: token-exchange
  tokenUrl: https://login.example.com/oauth/token
  clientId: "{{clientId}}"
  clientSecret: "{{clientSecret}}"
  subjectToken: "{{userToken}}"
  subjectTokenType: access_token   # or id_token, refresh_token, jwt, saml2, or a URN
  audience: orders-api
```

**A token bound to a key** (DPoP, RFC 9449). Tick **Bind the token to a key (DPoP)** (`dpop: true`): the token request and every request sent with the token carry a `DPoP` header, a short proof signed for that method and address, and the token goes out as `Authorization: DPoP …`. A server that asks for its own nonce (`use_dpop_nonce`) is answered once, with it. Without a **DPoP private key** (`dpopKey`: a PEM or JWK, ES256, RS256 or Ed25519) a key is made for the session and kept as long as the cached token. A redirect gets a proof of its own.

**Get token** (OAuth 2.0): runs the grant now, with the active environment, and shows whether the token call works, when the token ends, its scope and the token masked, with the token endpoint's own error when it fails. From a terminal: `testpion auth token <collection> [request] --json`; agents: the `auth_token` MCP tool.

A copied cURL command with `--digest -u user:password` or `--aws-sigv4 "aws:amz:<region>:<service>" -u <access key>:<secret key>` imports as Digest or AWS Signature auth, and both round-trip through Postman collections.

Every credential field accepts `{{variables}}`. Keep credentials in [secret environment variables](./environments.md#secrets) so they never end up in workspace files. Resolved credentials are automatically registered for redaction.

:::
