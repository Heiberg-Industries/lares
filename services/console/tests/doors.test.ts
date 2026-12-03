import { describe, expect, it } from 'vitest';
import { SLACK_APP_DESCRIPTION, slackExistingAppSteps, slackManifest, slackBotScopes, telegramSteps, telegramConnectLink, doorStateText, doorTouched, slackClaimMessage } from '../lib/doors';
describe('door setup', () => {
  it('carries only this agent request URLs', () => {
    const { manifest, createUrl } = slackManifest({name:'bookkeeper',display:'Bookkeeper',role:'creative'}, 'https://doors.example.com');
    expect(JSON.stringify(manifest)).toContain('https://doors.example.com/api/doors/bookkeeper/slack/events');
    expect(JSON.stringify(manifest)).not.toContain('chief-of-staff');
    expect(createUrl).toMatch(/^https:\/\/api\.slack\.com\/apps\?new_app=1&manifest_json=/);
    expect(JSON.parse(new URL(createUrl).searchParams.get('manifest_json')!)).toEqual(manifest);
  });
  it('requests exactly the scopes and events for direct messages and mentions, and nothing that reads a channel', () => {
    const {manifest}=slackManifest({name:'b',display:'B',role:'creative'},'https://c.example.com');
    expect(manifest.oauth_config.scopes.bot).toEqual(['chat:write','im:history','app_mentions:read','assistant:write','files:read','files:write']);
    expect(manifest.settings.event_subscriptions.bot_events).toEqual(['message.im','app_mention']);
  });
  it('makes Slack label the app an agent, with a description, and tells the owner to upload the icon', () => {
    const {manifest}=slackManifest({name:'b',display:'B',role:'creative'},'https://c.example.com');
    expect(manifest.features.agent_view.agent_description.length).toBeGreaterThan(0);
    expect(manifest.features.agent_view.agent_description.length).toBeLessThanOrEqual(300);
    expect(manifest.display_information.description).toBeTruthy();
    expect(slackExistingAppSteps.join(' ')).toMatch(/icon/i);
    expect(slackExistingAppSteps.join(' ')).toMatch(/cannot be undone/);
  });
  it('keeps the bot online, sets a neutral background colour and up to four plain suggested prompts', () => {
    const {manifest}=slackManifest({name:'b',display:'B',role:'creative'},'https://c.example.com');
    expect(manifest.features.bot_user.always_online).toBe(true);
    expect(manifest.display_information.background_color).toMatch(/^#[0-9a-f]{6}$/i);
    const prompts=manifest.features.agent_view.suggested_prompts;
    expect(prompts.length).toBeGreaterThan(0);
    expect(prompts.length).toBeLessThanOrEqual(4);
    for(const p of prompts){expect(p.title).toBeTruthy();expect(p.message).toBeTruthy();}
  });
  it('uses the definition description for the profile and the agent, cut to Slack limits, else the default', () => {
    const base={name:'b',display:'B',role:'creative'};
    const own=slackManifest({...base,description:'Keeps the books.'},'https://c.example.com').manifest;
    expect(own.display_information.description).toBe('Keeps the books.');
    expect(own.features.agent_view.agent_description).toBe('Keeps the books.');
    const long=slackManifest({...base,description:'x'.repeat(500)},'https://c.example.com').manifest;
    expect(long.display_information.description.length).toBe(140);
    expect(long.features.agent_view.agent_description.length).toBe(300);
    for(const description of [undefined,'','   ']){
      const m=slackManifest({...base,...(description===undefined?{}:{description})},'https://c.example.com').manifest;
      expect(m.display_information.description).toBe(SLACK_APP_DESCRIPTION);
      expect(m.features.agent_view.agent_description).toBe(SLACK_APP_DESCRIPTION);
    }
  });
  it('lets only the chief of staff open the direct-message conversation for its scheduled messages', () => {
    const {manifest}=slackManifest({name:'b',display:'B',role:'chief-of-staff'},'https://c.example.com');
    expect(manifest.oauth_config.scopes.bot).toEqual(['chat:write','im:history','app_mentions:read','assistant:write','files:read','files:write','im:write']);
    expect(manifest.settings.event_subscriptions.bot_events).toEqual(['message.im','app_mention']);
    expect(slackBotScopes('chief-of-staff')).toEqual(['chat:write','im:history','app_mentions:read','assistant:write','files:read','files:write','im:write']);
    expect(slackBotScopes('creative')).toEqual(['chat:write','im:history','app_mentions:read','assistant:write','files:read','files:write']);
  });
  it.each(['bookkeeper','','Chief-of-staff'])('gives an unknown or future role %j no im:write by default', role => {
    expect(slackBotScopes(role)).not.toContain('im:write');
    expect(slackManifest({name:'b',display:'B',role},'https://c.example.com').manifest.oauth_config.scopes.bot).toEqual(['chat:write','im:history','app_mentions:read','assistant:write','files:read','files:write']);
  });
  it('gives ordered BotFather instructions naming the agent', () => {
    const steps=telegramSteps('Bookkeeper');
    expect(steps[0].text).toMatch(/BotFather/);
    expect(steps.map(s=>s.step)).toEqual([1,2,3,4]);
    expect(JSON.stringify(steps)).toContain('Bookkeeper');
  });
  it.each(['http://doors.example.com','https://user:password@doors.example.com','https://doors.example.com/base','https://doors.example.com?x=1'])('refuses an invalid public origin %s',origin=>{
    expect(()=>slackManifest({name:'bookkeeper',display:'Bookkeeper',role:'creative'},origin)).toThrow();
  });
  it('rejects path injection',()=>expect(()=>slackManifest({name:'../other',display:'B',role:'creative'},'https://doors.example.com')).toThrow());
  it('builds the Telegram tap link only from a plain bot username and a 24 character code',()=>{
    const code='A1'.repeat(12);
    expect(telegramConnectLink('example_bot',code)).toBe(`https://t.me/example_bot?start=${code}`);
    expect(()=>telegramConnectLink('example bot',code)).toThrow();
    expect(()=>telegramConnectLink('example_bot','short')).toThrow();
    expect(()=>telegramConnectLink('example_bot/../x',code)).toThrow();
    expect(slackClaimMessage(code)).toBe(`claim ${code}`);
  });
  it('shows Pending only for a door the owner has touched',()=>{
    const base={kind:'telegram',enabled:false,claimed:false,pending:true,pending_reason:'Apply',applied:false};
    expect(doorTouched(base)).toBe(false);expect(doorStateText(base)).toBe('Not set up');expect(doorStateText(undefined)).toBe('Not set up');
    expect(doorStateText({...base,configured:true})).toBe('Pending: Apply');
    expect(doorStateText({...base,enabled:true,pending:false,applied:true,claimed:true})).toBe('Connected');
  });
});
