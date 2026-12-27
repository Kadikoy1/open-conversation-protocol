import { createPilot } from './connector';

export default createPilot({
  label: 'ChatGPT',
  issuer: 'https://chatgpt-pilot.staging.openconversationprotocol.org',
  clientId: 'https://chatgpt.com/oauth/client.json',
  redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect',
  participant: '6afcd079-cf19-4c07-a378-32b806ebb4ff',
});
