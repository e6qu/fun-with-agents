// The parts of the agents, workflows and observability views (DESIGN 32.3):
// the breadcrumb, the jump-to combobox, the span waterfall, the metric table
// and the usage meter.

import type { Meta, StoryObj } from '@storybook/html-vite';
import { Breadcrumb, Combobox as JumpBox, button, el, metricTable, spanWaterfall, usageMeter } from '../src/index.ts';

const meta: Meta = { title: 'Views' };
export default meta;

export const Breadcrumbs: StoryObj = {
  render: () => {
    const said = el('p', { role: 'status' }, 'Nothing opened yet.');
    const trail = new Breadcrumb({ onOpen: (id) => (said.textContent = `Opened ${id}.`) });
    const buttons = new Breadcrumb({ label: 'Agents', buttons: true, onOpen: (id) => (said.textContent = `Opened ${id}.`) });
    buttons.update([
      { id: 'main', label: 'main', href: '' },
      { id: 'test-fixer', label: 'test-fixer', href: '' },
    ]);
    const path = [
      { id: 'main', label: 'main', href: '#c=main' },
      { id: 'main.w1', label: 'main.w1', href: '#c=main.w1' },
      { id: 'main.w1.build', label: 'main.w1.build', href: '#c=main.w1.build' },
    ];
    trail.update(path);
    // A page draws its trail again on each event; the tests use this to check the focus survives it.
    const deeper = button('Go deeper', { attributes: { id: 'crumbs-deeper' }, onClick: () => trail.update([...path, { id: 'main.w1.build.test', label: 'main.w1.build.test', href: '#c=main.w1.build.test' }]) });
    return el('div', {}, trail.element, buttons.element, deeper, said);
  },
};

const PLACES = [
  { id: 'agent:main', label: 'main', detail: 'lead, Running' },
  { id: 'workflow:main.w1', label: 'main.w1', detail: 'workflow, Running' },
  { id: 'node:main.w1.plan', label: 'plan in main.w1', detail: 'workflow node, planner, Completed' },
  { id: 'node:main.w1.build', label: 'build in main.w1', detail: 'workflow node, builder, Running' },
  { id: 'file:/workspace/notes.txt', label: '/workspace/notes.txt', detail: "file in main's workspace" },
];

export const Combobox: StoryObj = {
  render: () => {
    const said = el('p', { role: 'status' }, 'Nothing opened yet.');
    const box = new JumpBox({
      label: 'Jump to',
      description: 'An agent, a workflow, a node or a file.',
      search: (text) => PLACES.filter((place) => text.trim() === '' || `${place.label} ${place.detail}`.toLowerCase().includes(text.trim().toLowerCase())),
      onChoose: (id) => (said.textContent = `Opened ${id}.`),
    });
    return el('div', { class: 'story-narrow' }, said, box.element);
  },
};

export const Waterfall: StoryObj = {
  render: () =>
    spanWaterfall('Turn 1 spans', [
      { key: 'a', name: 'turn 1', depth: 0, start: '0 ms', duration: '1.5 s', status: 'ok', tone: 'neutral', offset: 0, width: 1 },
      { key: 'b', name: 'model call', depth: 1, start: '20 ms', duration: '900 ms', status: 'ok', tone: 'neutral', offset: 0.013, width: 0.6 },
      { key: 'c', name: button('tool call c7', { variant: 'link' }), depth: 1, start: '950 ms', duration: '30 ms', status: 'error: boom', tone: 'danger', offset: 0.633, width: 0.02 },
      { key: 'd', name: 'egress request', depth: 2, start: '955 ms', duration: '20 ms', status: 'unset', tone: 'neutral', offset: 0.637, width: 0.013 },
    ], ['0 ms', '750 ms', '1.5 s']),
};

export const MetricTable: StoryObj = {
  render: () =>
    metricTable(
      'Metrics',
      [{ label: 'Kind' }, { label: 'Attributes' }, { label: 'Value', numeric: true }],
      [
        { key: 'a', name: 'gen_ai.client.token.usage', cells: ['counter', 'kind=input', '1,200 tokens in all'], value: 1200, group: 'gen_ai.client.token.usage' },
        { key: 'b', name: 'gen_ai.client.token.usage', cells: ['counter', 'kind=output', '300 tokens in all'], value: 300, group: 'gen_ai.client.token.usage' },
        { key: 'c', name: 'fwa.tool.duration', cells: ['histogram', 'none', '4 observations, mean 0.2 s, sum 0.8 s'], value: 0.2, group: 'fwa.tool.duration' },
      ],
    ),
};

export const Meters: StoryObj = {
  render: () => el('div', { class: 'story-form' }, usageMeter('Tokens', 1200, 10_000, '1,200 of 10,000 tokens (12%)'), usageMeter('Spend', 950_000, 1_000_000, '$0.95 of $1.00')),
};
