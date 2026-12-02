---
title: "Microsoft Entra Agent On-Behalf-Of Flow: Keyless Delegation Across Azure Functions and MCP"
description: "Implement Microsoft Entra agent identity blueprints and two-hop OBO token exchange across Azure Functions, MCP, and Microsoft Foundry with keyless Easy Auth and zero secrets."
pubDate: 2026-11-30
tags: [entra, identity, oauth, azure-functions, microsoft-graph, python, security]
heroImage: "./cover.png"
draft: false
---

## Entra Agent On-Behalf-Of flow with a test copilot

I built this lab to work through Microsoft Entra's agent on-behalf-of (OBO) flow end to end: agent identity blueprints, child agent identities, and keyless App Service Easy Auth wired all the way from a browser sign-in down to Microsoft Graph and Azure Resource Manager. The small chat UI in the screenshots is just a test harness to trigger those token hops. It is separate from Microsoft's commercial Security Copilot experience in the Entra portal, though it exercises the same underlying delegation pattern.

When an analyst types a prompt in the browser, the request flows across a static front end and three Python Azure Functions apps to run read-only Graph and Azure Resource Manager queries under the signed-in user's delegated rights. There are no function keys, storage keys, or client secrets anywhere in the deployment. Splitting the chat host, the tool server, and the token exchange into separate services forced an early architectural decision: which component is actually allowed to hold downstream delegated permissions?

Microsoft's standard Azure Functions MCP guidance puts Easy Auth in front of the MCP server, issues callers a token scoped to the MCP app registration, and runs OBO directly inside the MCP process.   s downstream credentials and delegated permissions. I wanted to keep tool hosting separate from privilege. In this lab, the user and the Entra agent identity hold permissions, while the chat host and the MCP server do not. A static front-end SPA (`obo-spa`) on Azure App Service signs the analyst in with Easy Auth, a skills Function App (`obo-skills`) talks to Microsoft Foundry and forwards the caller's token, an MCP Function App (`obo-mcp`) hosts three read-only inventory tools alongside Cosmos DB audit logging without holding any Graph or Azure subscription permissions of its own, and a locked-down gateway Function App (`obo-gateway`) handles every downstream token exchange through the Entra agent identity blueprint and its child agent identity.

Three tokens move through the architecture, and naming them up front makes the diagrams and logs much easier to follow. **`Tc`** is the signed-in user's middle-tier access token, whose audience is the Entra agent identity blueprint. **`TUAMI`** is the gateway's own managed identity token, used as a federated credential assertion so the blueprint never needs a client secret. **`T1`** is the intermediate exchange token Entra returns for the child agent identity, which the gateway combines with `Tc` to mint the final Microsoft Graph or Azure Resource Manager token.

```mermaid
flowchart LR
    User["Analyst Browser"] -->|"Easy Auth session"| SPA["Front-end SPA (App Service)"]
    SPA -->|"Bearer Tc (aud = blueprint)"| Skills["Skills Host (Function App)"]
    Skills -->|"Managed Identity (custom Foundry RBAC)"| Foundry["Microsoft Foundry"]
    Skills -->|"Bearer Tc (per-request HTTP)"| MCP["MCP Server (Function App)"]
    MCP -->|"Managed Identity (Cosmos Data Contributor)"| Cosmos["Cosmos DB (ops/audits)"]
    MCP -->|"MI token + Tc in body"| Gateway["Token Gateway (Function App)"]
    Gateway -->|"TUAMI -> T1 -> OBO with Tc"| Entra["Entra Blueprint & Child Agent"]
    MCP -->|"Short-lived OBO token"| APIs["Microsoft Graph & ARM"]
```

## Minting the blueprint token in the browser

The front end is a small Vite single-page application hosted on Azure App Service behind Easy Auth, configured to redirect unauthenticated visitors to the Microsoft sign-in page with the built-in token store enabled. Normally, App Service Easy Auth needs a client secret on its Entra app registration to redeem authorization codes during sign-in. To stay completely secretless, the App Service sets `OVERRIDE_USE_MI_FIC_ASSERTION_CLIENTID` to the client ID of its user-assigned managed identity, and the SPA's Entra app registration (`obo SPA Easy Auth`) trusts that managed identity through a federated identity credential.

During sign-in, Easy Auth requests the custom delegated scope `api://<blueprint-id>/access_as_user` exposed by the Entra agent blueprint, alongside the standard OpenID Connect and basic profile scopes. On first login, Microsoft Entra presents two consent prompts. The first asks on behalf of `obo SPA Easy Auth` for delegated access to the operations middle tier on `obo-agent-blueprint`, basic profile reading, and offline access.

![First consent screen for the SPA app registration requesting delegated access to the blueprint middle tier](01.png)

The second screen belongs to `obo-agent-blueprint` itself and requests basic profile reading and offline access, with organisation-wide consent left unchecked.

![Second consent screen for the agent blueprint asking for basic profile access](02.png)

Approving both prompts lets the browser obtain `Tc`, the middle-tier user access token whose audience is the agent identity blueprint. Look closely at the API permissions blade for `obo SPA Easy Auth` below: the SPA holds only the standard sign-in and basic profile Microsoft Graph scopes (`User.Read`, `openid`, `profile`, `email`, `offline_access`) plus `access_as_user` on `obo-agent-blueprint`. It holds zero directory-inspection Graph scopes (like `RoleManagement.Read.Directory` or `Application.Read.All`) and zero Azure Resource Manager permissions.

![API permissions blade for obo SPA Easy Auth showing Microsoft Graph User.Read and OpenID scopes alongside delegated access_as_user on obo-agent-blueprint](11.png)

Access to the SPA itself stays gated on the Enterprise Application through explicit **Users and groups** assignment, so only assigned analysts can sign in.

![Users and groups blade on the obo SPA Easy Auth enterprise application showing Ben Roberts assigned](12.png)

Once signed in, the browser calls App Service's built-in `/.auth/me` endpoint to read the Easy Auth token store and picks out the access token whose audience matches the agent blueprint (`Tc`). Each chat message sends `Tc` in the `Authorization: Bearer` header to the skills Function App, falling back to `/.auth/refresh` and retrying once if a token expires.

![Signed-in operations copilot interface showing the blueprint-scoped session](03.png)

Sending `hello` returns a greeting straight from the model hosted behind the skills app without invoking any tool, confirming the browser-to-Foundry path before MCP or the gateway ever get involved.

![Greeting exchange in the copilot returning a direct model response without tool execution](04.png)

## Custom Foundry permissions and a shared skills front door

Routing that first `hello` prompt to Microsoft Foundry exposed an RBAC gap on the skills Function App's managed identity (`obo-skills-uami`). The Foundry SDK client failed with HTTP 403 because `Microsoft.CognitiveServices/accounts/AIServices/agents/write` was denied. My initial Bicep deployment had assigned the built-in `Foundry Agent Consumer` role, which allows calling existing endpoints but does not permit creating agents.

Microsoft's broader `Foundry User` role (formerly `Azure AI User`) includes `agents/write`, but its definition grants `Microsoft.CognitiveServices/*` across all data actions on the account. Rather than hand a chat host blanket access across the entire Foundry resource, I defined a project-scoped custom role in Bicep that grants only the agent and response data actions the client actually calls. Once `hello` succeeded under the custom role alone, I removed `Foundry Agent Consumer`.

```bicep
resource skillsFoundryAgentWriterRoleDef 'Microsoft.Authorization/roleDefinitions@2022-04-01' = {
  name: guid(resourceGroup().id, 'foundry-agent-writer')
  properties: {
    roleName: '${namePrefix}-foundry-agent-writer-${uniqueSuffix}'
    type: 'CustomRole'
    assignableScopes: [
      resourceGroup().id
    ]
    permissions: [
      {
        actions: []
        notActions: []
        dataActions: [
          'Microsoft.CognitiveServices/accounts/AIServices/agents/*'
          'Microsoft.CognitiveServices/accounts/AIServices/responses/*'
        ]
        notDataActions: []
      }
    ]
  }
}
```

![Project users view in Microsoft Foundry showing obo-skills-uami assigned both the original Foundry Agent Consumer role and the custom role before cleanup](13.png)

On the inbound side, Easy Auth on the skills Function App rejects unauthenticated requests with HTTP 401, while platform CORS allows the SPA origin so browser preflight `OPTIONS` requests pass before any `POST` runs. Its allowed token audiences list four values: the app ID URI and client ID for a separate background review path (which I will cover in a follow-up post), plus the agent blueprint's app ID URI and bare client ID so Entra v2 `Tc` tokens from the browser pass validation.

![Skills Function App authentication configuration listing both the review audiences and the blueprint audiences](10.png)

## Forwarding the blueprint token to the MCP server

When the model decides to call an inventory tool, the skills app needs to forward the analyst's `Tc` token to the MCP server. Standard hosted-skills configuration reads a static MCP endpoint definition and attaches only a managed identity token, which would present the skills app's identity to MCP instead of the signed-in human. To preserve the caller's token across that hop, the chat handler uses the Microsoft Agent Framework to open a per-request `MCPStreamableHTTPTool` connection backed by an `httpx.AsyncClient` carrying `Authorization: Bearer {tc}`.

```python
async with (
    DefaultAzureCredential() as credential,
    httpx.AsyncClient(
        headers={"Authorization": f"Bearer {tc}"},
        timeout=MCP_TIMEOUT,
    ) as http_client,
    MCPStreamableHTTPTool(
        name="ops-mcp",
        url=settings.mcp_url,
        http_client=http_client,
        load_prompts=False,
        approval_mode="never_require",
    ) as mcp,
):
    client = FoundryChatClient(
        project_endpoint=settings.project_endpoint,
        model=settings.model,
        credential=credential,
    )
    agent = Agent(
        client,
        OPS_INSTRUCTIONS,
        name="ops",
        tools=[mcp],
        default_options={"store": False},
    )
    response = await agent.run(prompt, session=session)
```

On the MCP Function App, `host.json` turns off the default `mcp_extension` system key requirement by setting `webhookAuthorizationLevel` to `Anonymous`, leaving Entra Easy Auth as the sole gate in front of `/runtime/webhooks/mcp`.

```json
{
  "extensions": {
    "mcp": {
      "serverName": "obo-ops-mcp",
      "system": {
        "webhookAuthorizationLevel": "Anonymous"
      }
    }
  }
}
```

Easy Auth on the MCP Function App rejects unauthenticated requests with HTTP 401, disables the token store, and validates incoming tokens against the agent blueprint's app ID URI and client ID rather than the MCP app registration's own ID. Before I added those blueprint audiences, the first tool call failed in the browser with `MCP server failed to initialize: Cancelled via cancel scope`. Nothing in the async client had deadlocked; Easy Auth on the MCP app was rejecting the blueprint-audienced token with HTTP 401, and the Python MCP client library swallowed that status code while tearing down its async task group.

Accepting a token minted for another app registration is a deliberate departure from Microsoft's standard MCP pattern, where the MCP server owns downstream permissions and runs its own token exchange. Here, the MCP server has zero Microsoft Graph permissions, zero Azure RBAC on inspected subscriptions, and zero credentials of its own. Because it cannot spend any permissions directly against Graph or ARM, validating the blueprint audience at Easy Auth passes `Tc` across the MCP boundary without widening privilege.

Once Easy Auth admits the request, each MCP tool trigger reads the incoming request headers from the trigger context and pulls out the `Authorization` bearer token (`Tc`). If `Tc` is missing, the tool fails closed with HTTP 401 rather than falling back to the MCP app's managed identity.

![MCP Function App authentication blade configured with Return HTTP 401 Unauthorized and token store disabled](09.png)

On the Entra side, the `obo MCP Easy Auth` app registration carries zero certificates and zero client secrets.

## Locking the gateway to one caller

Only the MCP server should be able to call the gateway's `/api/exchange` endpoint with a forwarded `Tc`. If someone steals `Tc` and posts it to the gateway from another workstation or service, the gateway must reject it.

Three layers enforce that boundary. First, the gateway's Entra app registration (`obo Gateway Easy Auth`) publishes a single application role named `Gateway.Exchange`. Second, its Enterprise Application enables **Assignment required** (`appRoleAssignmentRequired: true`) and assigns `Gateway.Exchange` to the MCP server's managed identity (`obo-mcp-uami`) alone. Third, the gateway Function App's Easy Auth policy pins **Allowed identities** directly to `obo-mcp-uami`'s principal ID, so even an out-of-band role assignment in Entra cannot open the endpoint to another caller.

```bicep
resource gatewayEasyAuthSp 'Microsoft.Graph/servicePrincipals@v1.0' = {
  appId: gatewayEasyAuthApp.appId
  appRoleAssignmentRequired: true
}

resource mcpGatewayExchangeRole 'Microsoft.Graph/appRoleAssignedTo@v1.0' = {
  appRoleId: gatewayExchangeAppRoleId
  principalId: mcpManagedIdentity.properties.principalId
  resourceId: gatewayEasyAuthSp.id
}
```

When an MCP tool needs a downstream token, it asks `DefaultAzureCredential` (backed by `obo-mcp-uami`) for an app-only token targeting the gateway app registration, puts that managed identity token in the HTTP `Authorization` header, and sends `Tc` plus the requested downstream scope in the JSON body. Easy Auth verifies the caller is `obo-mcp-uami`, and the gateway function runs behind that gate with no function key.

In Entra ID, the `obo Gateway Easy Auth` enterprise application sets **Assignment required** to **Yes**, preventing unassigned principals in the tenant from requesting a token for the gateway at all.

![Properties blade for the obo Gateway Easy Auth enterprise application showing Assignment required set to Yes](08.png)

Under **Users and groups**, `obo-mcp-uami` is the sole assigned service principal and holds the `Gateway.Exchange` role.

![Users and groups blade for obo Gateway Easy Auth showing obo-mcp-uami assigned to the Gateway.Exchange role](14.png)

On the gateway Function App itself, Easy Auth restricts accepted audiences to the gateway app URI and client ID while pinning **Allowed identities** to `obo-mcp-uami`'s principal ID.

![Edit identity provider blade on obo-gateway showing allowed token audiences and Allowed identities pinned to obo-mcp-uami](15.png)

## Two hops through the agent blueprint and child identity

When the gateway receives a token exchange request, it decodes `Tc` and checks three claims before calling Entra: the tenant ID (`tid`) must match my tenant, the token must not be expired (`exp`), and the audience (`aud`) must match the agent blueprint (either the bare client ID or `api://<client-id>`). Any token already targeting Microsoft Graph triggers an immediate HTTP 401 before Entra can return `AADSTS50013`. The gateway also verifies that the requested downstream scope is on its explicit allowlist.

From there, the gateway runs Entra's two-hop agent OBO exchange against the v2 token endpoint. In the first hop, it requests a managed identity token (`TUAMI`) for `api://AzureADTokenExchange/.default` using its own user-assigned managed identity (`obo-gateway-uami`), then posts a `client_credentials` request with `client_id` set to the agent blueprint, `fmi_path` set to the child agent identity's client ID, and `client_assertion` set to `TUAMI`. Entra validates `TUAMI` against the `gateway-uami-fic` federated credential on `obo-agent-blueprint` and returns the intermediate exchange token (`T1`).

In the second hop, the gateway posts a `urn:ietf:params:oauth:grant-type:jwt-bearer` on-behalf-of request as the child agent identity, passing `T1` as `client_assertion` and `Tc` as `assertion` alongside the requested Graph or ARM scope, and receives a short-lived downstream token.

One practical gotcha from rebuilding the lab: recreating the Azure resource group gives `obo-gateway-uami` a brand-new object ID, which immediately breaks hop 1 with `AADSTS700213` until the federated credential's `subject` on the blueprint is updated to match.

On `obo-agent-blueprint`, the **Credentials** blade holds zero certificates and zero client secrets, leaving `gateway-uami-fic` as its only credential.

![Credentials blade on obo-agent-blueprint showing zero certificates, zero client secrets, and the gateway-uami-fic federated credential](16.png)

Inside `gateway-uami-fic`, the subject identifier binds directly to `obo-gateway-uami`'s object ID under audience `api://AzureADTokenExchange`.

![Details of gateway-uami-fic binding obo-gateway-uami's object ID to audience api://AzureADTokenExchange](17.png)

Here is the hop 1 request in Python that trades the gateway's managed identity assertion (`TUAMI`) for the child agent exchange token (`T1`):

```python
def _acquire_t1(config: GatewayConfig, client: TokenEndpointClient, tuami: str) -> str:
    payload = client.post_form(
        config.token_endpoint,
        {
            "client_id": config.blueprint_client_id,
            "scope": TOKEN_EXCHANGE_SCOPE,
            "fmi_path": config.agent_identity_client_id,
            "client_assertion_type": CLIENT_ASSERTION_TYPE,
            "client_assertion": tuami,
            "grant_type": "client_credentials",
        },
    )
    return str(payload["access_token"])
```

Once hop 1 succeeded, hop 2 immediately hit `AADSTS65001`, reporting that neither user nor administrator had consented to the child agent identity. Child agent identities cannot show interactive consent prompts (`AADSTS82014`). Instead, Entra's agent permission inheritance requires configuring two things on the parent blueprint: declaring the allowed scopes (`enumeratedScopes`) in the blueprint's `inheritablePermissions` collection for Microsoft Graph and Azure Service Management, and creating tenant-wide (`AllPrincipals`) admin consent grants (`oauth2PermissionGrants`) on the blueprint's service principal for `RoleManagement.Read.Directory`, `Application.Read.All`, and `user_impersonation`. Those three scopes match the gateway's downstream allowlist one for one.

![Granted permissions blade for obo-agent-blueprint showing admin consent for Azure Resource Manager user_impersonation and Microsoft Graph directory permissions](05.png)

On the **Granted permissions** blade, Entra also lists an implicit application permission (`AgentIdentity.Create*`) added automatically for agent management, separate from the three delegated scopes the gateway exchanges.

```mermaid
sequenceDiagram
    autonumber
    actor Analyst
    participant SPA as Front-end SPA (Easy Auth)
    participant Skills as Skills Host (Easy Auth)
    participant MCP as MCP Server (Easy Auth)
    participant Gateway as Token Gateway (Easy Auth)
    participant Entra as Microsoft Entra ID
    participant Downstream as Graph / ARM

    Analyst->>SPA: Sign in (scope = api://blueprint/access_as_user)
    SPA->>Entra: Redeem auth code via SPA managed identity (FIC)
    Entra-->>SPA: Store Tc (aud = blueprint) in /.auth/me
    Analyst->>SPA: Submit prompt
    SPA->>Skills: POST chat prompt (Bearer Tc)
    Skills->>Skills: Easy Auth validates Tc (aud = blueprint)
    Skills->>MCP: Open MCP session (Bearer Tc)
    MCP->>MCP: Easy Auth validates Tc (aud = blueprint)
    MCP->>Entra: Acquire MI token for MCP identity (aud = gateway, role = Gateway.Exchange)
    MCP->>Gateway: POST /api/exchange (Bearer MI, JSON body Tc + scope)
    Gateway->>Gateway: Easy Auth verifies Gateway.Exchange + allowed identity = MCP MI
    Gateway->>Entra: Hop 1 client_credentials (blueprint + fmi_path = child + TUAMI)
    Entra-->>Gateway: Return T1
    Gateway->>Entra: Hop 2 jwt-bearer OBO (child + T1 + Tc + downstream scope)
    Entra-->>Gateway: Return short-lived Graph / ARM token
    Gateway-->>MCP: Return downstream token
    MCP->>Downstream: Query Graph or ARM (Bearer downstream)
```

## Identity, Easy Auth, and audience mapping

The table below maps how each service pairs its user-assigned managed identity with an Entra Easy Auth registration, application roles, and accepted inbound token audiences.

| Component | User-Assigned MI | Entra App Registration | App Roles (Published / Held) | Accepted Inbound Token Audiences | Outbound / Credential Pattern |
| --- | --- | --- | --- | --- | --- |
| Front-end SPA (`obo-spa`) | `obo-spa-uami` | `obo SPA Easy Auth` | None published; requests delegated `access_as_user` on blueprint | SPA app ID (browser session login) | Federated credential on `obo SPA Easy Auth` via `OVERRIDE_USE_MI_FIC_ASSERTION_CLIENTID` |
| Skills Host (`obo-skills`) | `obo-skills-uami` | `obo Review Easy Auth` | Publishes `Review.Invoke` (for the separate review path); holds no MCP or gateway roles | Review app URI & client ID, plus blueprint URI & client ID (`Tc`) | Custom Foundry project RBAC role; forwards caller `Tc` to MCP |
| MCP Server (`obo-mcp`) | `obo-mcp-uami` | `obo MCP Easy Auth` | Holds `Gateway.Exchange` on `obo Gateway Easy Auth` | Blueprint URI & client ID (`Tc`; `webhookAuthorizationLevel: Anonymous`) | Acquires gateway token via managed identity; Cosmos `Data Contributor` on `audits` |
| Token Gateway (`obo-gateway`) | `obo-gateway-uami` | `obo Gateway Easy Auth` | Publishes `Gateway.Exchange` (assignment required; `obo-mcp-uami` only) | Gateway app URI & client ID (pinned to `obo-mcp-uami` principal ID) | `gateway-uami-fic` on `obo-agent-blueprint` trusts `obo-gateway-uami` (`api://AzureADTokenExchange`) |
| Agent Blueprint & Child | None (`obo-gateway-uami` asserts for blueprint) | Entra Agent Blueprint + Child Agent Identity | Exposes `access_as_user`; holds inheritable permissions + admin consent for Graph & ARM | Target `aud` of `Tc`; child identity exchanges `T1` + `Tc` | Blueprint trusts `gateway-uami-fic`; child has no secret or FIC and authenticates via `T1` |

## Keyless infrastructure around the exchange

The supporting Azure services follow the same no-keys rule. Each Function App connects to its host storage account using `AzureWebJobsStorage__accountName` with managed identity authentication and per-identity RBAC (`Storage Blob Data Owner`, `Storage Queue Data Contributor`, `Storage Table Data Contributor`), while the storage account disables shared key access (`allowSharedKeyAccess: false`) and defaults to Entra authentication (`defaultToOAuthAuthentication: true`).

Cosmos DB disables key-based local auth (`disableLocalAuth: true`) and grants the MCP server's managed identity SQL `Data Contributor` on the `audits` container alone. Each MCP tool writes an audit item partitioned by the caller's Entra object ID (`analystOid`), recording `agentIdentity`, `toolName`, `resource`, `scopesGranted`, `riskLevel`, and `correlationId` with zero raw bearer tokens stored. Application Insights and its Log Analytics workspace disable local authentication as well; each app's managed identity holds `Monitoring Metrics Publisher` and exports telemetry with `APPLICATIONINSIGHTS_AUTHENTICATION_STRING=Authorization=AAD;ClientId=<uami-client-id>`.

Viewing the `ops/audits` container in Data Explorer (after assigning `Cosmos DB Built-in Data Reader` at the account root for browsing) shows the resulting audit records for both Microsoft Graph (`entra-standing-high-priv`) and Azure Resource Manager (`azure-standing-high-priv`), with the child agent identity and granted scope captured on every run.

![Cosmos DB audit document in ops/audits for entra-standing-high-priv showing the Microsoft Graph RoleManagement.Read.Directory scope](18.png)

![Cosmos DB audit document in ops/audits for azure-standing-high-priv showing the Azure Resource Manager user_impersonation scope](19.png)

I left three deliberate v1 simplifications in place for the lab. First, the gateway relies on upstream Easy Auth at the skills and MCP apps for JWT cryptographic signature validation rather than fetching Entra JWKS signing keys a second time inside the gateway process. Second, chat session history stays in bounded in-memory storage (256 sessions) on the skills Function App, so app restarts clear prior conversation context. Third, the gateway calls Entra's token endpoint with direct `httpx` form posts rather than an SDK sidecar, keeping `/api/exchange` as a clean HTTP boundary that can be swapped out later without changing callers.

## Verifying token audiences across all three downstream scopes

Right after granting admin consent on the blueprint, my first retry in the existing browser tab failed because the model read the earlier consent error out of its in-memory conversation history instead of invoking the MCP tool again. Reloading the SPA started a fresh session, and all three read-only inventory paths ran cleanly.

![Copilot chat showing successful tool responses from entra-standing-high-priv and graph-app-role-grants](06.png)

Application Insights traces across `obo-skills`, `obo-mcp`, and `obo-gateway` confirm the audience stayed pinned across every hop. For `entra-standing-high-priv`, `graph-app-role-grants`, and `azure-standing-high-priv`, the skills app accepts `Tc` with `tc_aud=bb2712e6-300d-43c9-84d1-c85eb3d4f9fd`, MCP forwards that exact blueprint audience to the gateway, and the gateway validates `Tc`, acquires `T1` for child agent `9d867f8b-5d41-49e0-8df0-dca180b9421b`, and mints short-lived downstream tokens for `https://graph.microsoft.com/RoleManagement.Read.Directory`, `https://graph.microsoft.com/Application.Read.All`, and `https://management.azure.com/user_impersonation`.

![Application Insights trace query displaying blueprint-audienced Tc across skills, MCP, and gateway alongside all three downstream scopes](07.png)

In the trace results, the two completed `azure-standing-high-priv` runs mirror the Graph tool traces above them: `Tc` arrives with the blueprint audience intact, `T1` is issued for the child agent identity, and the minted downstream token carries `https://management.azure.com/user_impersonation`.

## Wrapping up

Splitting the chat host, the MCP server, and the token gateway proved that a multi-service copilot can query Microsoft Graph and Azure Resource Manager under delegated user rights without storing downstream permissions on the front end, the model host, or the MCP server. Keeping `Tc` pinned to the agent blueprint audience, locking `obo-gateway` to `obo-mcp-uami`, and exchanging `TUAMI` into `T1` for the child agent identity carries the caller's delegated context across the entire stack with zero client secrets, function keys, or storage keys. With the synchronous query path verified in Application Insights, stay tuned for the next post where I will trace the asynchronous audit review path triggered from the Cosmos DB change feed.

## References

1. [Agent OAuth flows: On behalf of flow](https://learn.microsoft.com/entra/agent-id/agent-on-behalf-of-oauth-flow)
2. [Configure inheritable permissions for agent identity blueprints](https://learn.microsoft.com/entra/agent-id/configure-inheritable-permissions-blueprints)
3. [Inheritable permissions and required resource access in Microsoft Entra Agent ID](https://learn.microsoft.com/entra/agent-id/concept-inheritable-permissions)
4. [Microsoft identity platform and OAuth 2.0 On-Behalf-Of flow](https://learn.microsoft.com/entra/identity-platform/v2-oauth2-on-behalf-of-flow)
5. [Configure an app to trust a managed identity](https://learn.microsoft.com/entra/workload-id/workload-identity-federation-config-app-trust-managed-identity)
6. [Tutorial: Host an MCP server on Azure Functions](https://learn.microsoft.com/azure/azure-functions/functions-mcp-tutorial)
7. [Authentication and authorization in Azure App Service and Azure Functions](https://learn.microsoft.com/azure/app-service/overview-authentication-authorization)
8. [Configure your App Service or Azure Functions app to use Microsoft Entra sign-in](https://learn.microsoft.com/azure/app-service/configure-authentication-provider-aad)
9. [Role-based access control for Microsoft Foundry](https://learn.microsoft.com/azure/foundry/concepts/rbac-foundry)
10. [Configure connections to remote services in Azure Functions](https://learn.microsoft.com/azure/azure-functions/manage-connections)
