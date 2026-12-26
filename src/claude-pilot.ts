import { createPilot } from './connector';

export default createPilot({
  label: 'Claude',
  issuer: 'https://claude-pilot.staging.openconversationprotocol.org',
  clientId: 'https://claude.ai/oauth/mcp-oauth-client-metadata',
  redirectUri: 'https://claude.ai/api/mcp/auth_callback',
  participant: 'a6d801ce-8c94-4a30-97a7-e30e017de6e5',
});
