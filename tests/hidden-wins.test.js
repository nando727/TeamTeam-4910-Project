// usability an element marked hidden stays hidden whatever its class, so the
// password rules notice is only seen when a submit is refused
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, test, expect } from 'vitest';

const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
const script = readFileSync(new URL('../public/password-rules.js', import.meta.url), 'utf8');

// just enough DOM for password-rules.js: one field, two rules, no confirm field
function runRules() {
  const listeners = {};
  const on = name => (type, fn) => { listeners[`${name}:${type}`] = fn; };
  const classes = () => { const set = new Set(); return { toggle: (c, v) => (v ? set.add(c) : set.delete(c)), has: c => set.has(c) }; };
  const rule = (pattern, label) => ({ textContent: label, classList: classes(), getAttribute: () => pattern });
  const form = { addEventListener: on('form'), querySelector: () => null };
  const input = { id: 'pw', value: '', required: true, form, addEventListener: on('input'), focus() {} };
  const rules = [rule('.{8,}', 'At least 8 characters'), rule('[0-9]', 'One number (0-9)')];
  let notice;
  const list = {
    getAttribute: () => 'pw',
    querySelectorAll: () => rules,
    parentNode: { insertBefore: el => { notice = el; } },
  };
  const document = {
    querySelectorAll: () => [list],
    getElementById: () => input,
    createElement: () => ({ setAttribute() {} }),
  };
  vm.runInNewContext(script, { document });
  const submit = () => { let stopped = false; listeners['form:submit']({ preventDefault: () => { stopped = true; } }); return stopped; };
  const type = value => { input.value = value; listeners['input:input'](); };
  return { notice, submit, type };
}

describe('hidden always wins', () => {
  test('the stylesheet hides [hidden] over any class display rule', () => {
    expect(css).toContain('[hidden] { display: none !important; }');
    expect(css).toMatch(/\.error, \.success, \.info \{\s*display: flow-root/);
  });

  test('the password rules notice starts hidden, as an .error box', () => {
    const { notice } = runRules();
    expect(notice.className).toBe('error');
    expect(notice.hidden).toBe(true);
  });

  test('a refused submit shows the notice naming the rule, typing hides it again', () => {
    const { notice, submit, type } = runRules();
    type('short');

    expect(submit()).toBe(true);
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toContain('At least 8 characters');

    type('shorter1');
    expect(notice.hidden).toBe(true);
  });

  test('a password that meets every rule submits with the notice still hidden', () => {
    const { notice, submit, type } = runRules();
    type('longenough1');

    expect(submit()).toBe(false);
    expect(notice.hidden).toBe(true);
  });
});
