import { ServerConnection } from '@jupyterlab/services';
import { nullTranslator } from '@jupyterlab/translation';

import { TabularDataViewer } from '../widget';

const SHEETS = { sheets: ['aaa', 'zzz'], sourceType: 'excel' };
const COLUMNS = [{ name: 'a', type: 'int64' }];

/** A server on which the sheet "aaa" is too large. */
const answer = (url: string, sheet?: string): [number, object] => {
  if (sheet !== 'zzz') {
    return [400, { error: 'This table is too large to preview', ...SHEETS }];
  }
  return url.endsWith('metadata')
    ? [200, { columns: COLUMNS, totalRows: 1, ...SHEETS }]
    : [200, { data: [{ a: 7 }], totalRows: 1, hasMore: false }];
};

const settle = () => new Promise(resolve => setTimeout(resolve, 20));

describe('TabularDataViewer', () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = jest.fn();
    jest
      .spyOn(ServerConnection, 'makeRequest')
      .mockImplementation(async (url, init) => {
        const { sheet } = JSON.parse(init.body as string);
        const [status, body] = answer(url, sheet);
        return {
          ok: status === 200,
          status,
          text: async () => JSON.stringify(body)
        } as Response;
      });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('can switch away from a first sheet that is too large', async () => {
    const viewer = new TabularDataViewer(
      nullTranslator.load(''),
      'book.xlsx',
      () => undefined
    );
    const cells = () => viewer.node.querySelector('tbody')!.textContent;
    const tabs = () =>
      Array.from(
        viewer.node.querySelectorAll<HTMLButtonElement>(
          '.jp-TabularDataViewer-sheetTab'
        )
      );
    const active = () =>
      tabs().find(tab => tab.getAttribute('aria-current'))?.textContent;

    await settle();
    expect(cells()).toContain('too large to preview');
    expect(tabs().map(tab => tab.textContent)).toEqual(['aaa', 'zzz']);
    expect(active()).toBe('aaa');
    expect(viewer.node.querySelectorAll('col')).toHaveLength(0);

    tabs()[1].click();
    await settle();
    expect(cells()).toBe('7');
    expect(active()).toBe('zzz');

    tabs()[0].click();
    await settle();
    expect(cells()).toContain('too large to preview');
    expect(viewer.node.querySelector('thead')!.textContent).toBe('');
    viewer.dispose();
  });
});
