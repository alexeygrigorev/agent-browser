const status = document.querySelector('#status');
async function refresh() {
  const state = await chrome.runtime.sendMessage({ type: 'status' });
  status.textContent = state.status;
  const name = document.querySelector('#browser-name');
  name.textContent = state.browser?.name ? `Browser: ${state.browser.name}` : '';
  name.hidden = !state.browser?.name;
  document.querySelector('#disconnect').disabled = !state.enabled;
  const tabs = state.autoCloseTabs ?? [];
  document.querySelector('#idle-summary').textContent = tabs.length
    ? `${tabs.length} agent ${tabs.length === 1 ? 'tab' : 'tabs'} set to close after ${state.tabIdleMinutes} min idle`
    : 'No tabs scheduled for auto-close';
  const list = document.querySelector('#idle-list');
  if (list.childElementCount !== tabs.length || tabs.some((title, i) => list.children[i].textContent !== title)) {
    list.replaceChildren(...tabs.map(title => {
      const item = document.createElement('li');
      item.textContent = title;
      return item;
    }));
  }
  document.querySelector('#connect').disabled = state.enabled;
}
document.querySelector('#connect').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'connect' });
  await refresh();
});
document.querySelector('#disconnect').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'disconnect' });
  await refresh();
});
await refresh();
setInterval(refresh, 1000);
