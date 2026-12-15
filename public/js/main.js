import { mountHome } from './views/home.js';
import { mountExplorer } from './views/explorer.js';
import { mountCalculator } from './views/calculator.js';

const ROUTES = [
  { name: 'home', match: (p) => p === '/', mount: mountHome, title: 'FundingScope' },
  { name: 'explorer', match: (p) => p.startsWith('/funding-explorer'), mount: mountExplorer, title: 'Funding explorer · FundingScope' },
  { name: 'calculator', match: (p) => p.startsWith('/calculator'), mount: mountCalculator, title: 'Calculator · FundingScope' },
];

const app = document.getElementById('app');
let cleanup = () => {};

function render() {
  cleanup();
  const route = ROUTES.find((r) => r.match(location.pathname)) ?? ROUTES[0];
  document.title = route.title;
  document.querySelectorAll('[data-route]').forEach((a) => {
    a.classList.toggle('active', a.dataset.route === route.name);
  });
  app.innerHTML = '';
  cleanup = route.mount(app) ?? (() => {});
  window.scrollTo(0, 0);
}

export function navigate(path) {
  if (path === location.pathname + location.search) return;
  history.pushState({}, '', path);
  render();
}

document.addEventListener('click', (e) => {
  const link = e.target.closest('a[data-link]');
  if (!link || e.metaKey || e.ctrlKey || e.shiftKey || link.target === '_blank') return;
  e.preventDefault();
  document.body.classList.remove('nav-open');
  navigate(link.getAttribute('href'));
});

document.querySelector('.nav-toggle').addEventListener('click', (e) => {
  const open = document.body.classList.toggle('nav-open');
  e.currentTarget.setAttribute('aria-expanded', String(open));
});

window.addEventListener('popstate', render);
render();
