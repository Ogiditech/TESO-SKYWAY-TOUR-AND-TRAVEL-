// OWNED BY AGENT 2 — full notifications page (same data as the bell panel, live).
import { h, mount } from '../ui.js';
import { t } from '../i18n.js';
import { currentNotifications, notificationItem, markAllRead, reloadNotifications, onLive } from '../notify.js';
import { store } from '../store.js';

export default async function notificationsView(el) {
  await reloadNotifications();
  function render() {
    const items = currentNotifications();
    mount(el,
      h('div', { class: 'row between' }, h('h1', null, t('notif.title')),
        store.unread ? h('button', { class: 'btn btn-secondary btn-sm', type: 'button', onclick: async () => { await markAllRead(); render(); } }, t('notif.markAll')) : null),
      items.length ? h('ul', { class: 'notif-list plain-list stack' }, items.map((n) => notificationItem(n, { onRead: render }))) : h('div', { class: 'card empty' }, t('notif.empty')));
  }
  render();
  const u1 = onLive('notification', render);
  return () => u1();
}
