// The DOM build test/stylesheets.ts loads in Chrome: mounts App and writes each case's computed colour into #out.
import { mount } from 'svelte';
import App from './App.svelte';

const target = document.createElement('div');
document.body.prepend(target);
mount(App, { target });
const out: Record<string, string> = { body: getComputedStyle(document.body).color };
for (const el of document.querySelectorAll<HTMLElement>('[data-case]')) out[el.dataset.case!] = getComputedStyle(el).color;
document.getElementById('out')!.textContent = JSON.stringify(out);
