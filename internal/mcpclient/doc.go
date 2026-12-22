// Package mcpclient is a dependency-free (pure Go, zero CGO) Model Context
// Protocol client for remote MCP servers such as Notion's hosted
// https://mcp.notion.com/mcp endpoint.
//
// # Protocol revision
//
// The client pins MCP protocol revision 2025-06-18 (ProtocolVersion) and
// speaks the Streamable HTTP transport of that revision:
//
//   - Every JSON-RPC message is POSTed to the single MCP endpoint with
//     "Accept: application/json, text/event-stream"; a response may be a
//     single JSON object or an SSE stream that carries server notifications /
//     requests before the matching response.
//   - The session starts with "initialize", followed by the
//     "notifications/initialized" notification (answered with 202 Accepted).
//   - The server may assign an "Mcp-Session-Id" on the initialize response;
//     the client echoes it on every later request. A 404 on a request that
//     carried a session id means the session expired: the client drops it,
//     re-initializes once and retries the request once.
//   - After initialization every request carries the negotiated
//     "MCP-Protocol-Version" header. The server may answer initialize with
//     2025-03-26, which is wire-compatible for everything this client uses,
//     so both are accepted; any other revision is rejected.
//   - JSON-RPC batching (removed in 2025-06-18) and resuming a broken SSE
//     stream via GET + Last-Event-ID are deliberately not used.
//
// # Authorization
//
// Authorization follows the 2025-06-18 MCP authorization profile:
// OAuth 2.1 authorization code + PKCE (S256), RFC 9728 protected resource
// metadata (discovered from the 401 WWW-Authenticate "resource_metadata"
// parameter or the well-known URI), RFC 8414 authorization server metadata,
// RFC 7591 dynamic client registration as a public client
// (token_endpoint_auth_method "none"), an RFC 8252 loopback redirect on
// 127.0.0.1, RFC 8707 resource indicators on the authorization, token and
// refresh requests, RFC 9207 "iss" validation and RFC 7009 revocation.
//
// Issuers are compared as exact strings, and protected resource metadata
// must name exactly the resource its well-known URL was derived from.
//
// Every grant is bound to one MCP server (Grant.Resource). TokenManager
// refuses to load, refresh or hand out a grant for another resource, and
// Client refuses to attach tokens to an endpoint that is not that resource.
//
// Refresh tokens rotate. Notion warns that replaying a stale refresh token can
// revoke the whole connection, so TokenManager:
//   - holds a per-grant Locker (a file lock shared across processes) around
//     reload, rotation, persistence and disconnect;
//   - persists a RefreshInFlight marker before each refresh request and treats
//     an ambiguous outcome (lost or truncated answer, crash) as requiring a new
//     sign-in instead of replaying a possibly consumed refresh token;
//   - persists the rotated pair before any request uses it.
package mcpclient

// ProtocolVersion is the MCP revision this client requests.
const ProtocolVersion = "2025-06-18"

// supportedProtocolVersions are the revisions accepted from the server's
// initialize response.
var supportedProtocolVersions = map[string]bool{
	"2025-06-18": true,
	"2025-03-26": true,
}
