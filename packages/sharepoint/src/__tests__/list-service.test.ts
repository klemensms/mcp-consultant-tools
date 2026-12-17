import { describe, it, expect } from 'vitest';
import { ListService } from '../services/list-service.js';
import { fakeGraph } from './fake-graph.js';

const ROOT = { id: 'ROOT', name: 'root', folder: { childCount: 0 } };

function listService(responses: Record<string, unknown>, authMode = 'device-code') {
  const graph = fakeGraph(responses);
  const spo = {
    getAuthMode: () => authMode,
    getSiteById: () => ({ id: 'site', name: 'Example' }),
    getAuthenticatedGraphClient: async () => graph.client,
    handleError: (error: any) => error,
    sanitizeErrorMessage: (error: any) => String(error?.message ?? error),
  };
  return { service: new ListService(spo as any), calls: graph.calls };
}

describe('getItemByPath', () => {
  it.each(['/', '', '//'])('addresses the drive root as /root, not root:/ (path %j)', async (path) => {
    const { service, calls } = listService({ '/drives/D/root': ROOT });
    const item = await service.getItemByPath('site', 'D', path);
    expect(calls.map((c) => c.path)).toEqual(['/drives/D/root']);
    expect(item.id).toBe('ROOT');
  });

  it('addresses a nested path with root:', async () => {
    const { service, calls } = listService({ '/drives/D/root:/Shared/Plan.docx': { id: 'X', name: 'Plan.docx', file: {} } });
    await service.getItemByPath('site', 'D', 'Shared/Plan.docx');
    expect(calls[0].path).toBe('/drives/D/root:/Shared/Plan.docx');
  });
});

describe('getRecentItems', () => {
  const hit = (id: string, driveId: string, modified: string) => ({
    resource: { id, name: `${id}.docx`, webUrl: `https://contoso.sharepoint.com/${id}`, lastModifiedDateTime: modified, createdDateTime: modified, file: {}, parentReference: { driveId } },
  });
  const item = (id: string, modified: string) => ({
    id, name: `${id}.docx`, webUrl: `https://contoso.sharepoint.com/${id}`, lastModifiedDateTime: modified, createdDateTime: modified, file: {}, parentReference: { driveId: 'D' },
  });
  const recent = (offsetDays: number) => new Date(Date.now() - offsetDays * 86_400_000).toISOString();

  // Regression: the old call listed /root/children with $filter and $orderby, which Graph
  // rejects on a folder listing (400 "Invalid request") and which only saw the top folder.
  it('searches the library by its URL instead of filtering a folder listing', async () => {
    const { service, calls } = listService({
      '/drives/D': { id: 'D', webUrl: 'https://contoso.sharepoint.com/sites/s/Shared Documents' },
      '/search/query': { value: [{ hitsContainers: [{ hits: [] }] }] },
    });
    await service.getRecentItems('site', 'D', 5, 7);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /drives/D', 'POST /search/query']);
    const request = (calls[1].body as any).requests[0];
    expect(request.entityTypes).toEqual(['driveItem']);
    expect(request.query.queryString).toMatch(/^path:"https:\/\/contoso\.sharepoint\.com\/sites\/s\/Shared Documents" LastModifiedTime>=\d{4}-\d{2}-\d{2}$/);
    expect(request.sortProperties).toEqual([{ name: 'lastModifiedDateTime', isDescending: true }]);
  });

  it('keeps only hits from this drive and inside the window, newest first, capped at the limit', async () => {
    const { service } = listService({
      '/drives/D': { id: 'D', webUrl: 'https://contoso.sharepoint.com/sites/s/Shared Documents' },
      '/search/query': { value: [{ hitsContainers: [{ hits: [
        hit('older', 'D', recent(2)),
        hit('other-drive', 'OTHER', recent(1)),
        hit('newest', 'd', recent(0.5)),
        hit('outside-window', 'D', recent(10)),
        hit('oldest-in-window', 'D', recent(3)),
      ] }] }] },
      '/drives/D/items/newest': item('newest', recent(0.5)),
      '/drives/D/items/older': item('older', recent(2)),
    });
    const items = await service.getRecentItems('site', 'D', 2, 7);
    expect(items.map((i) => i.id)).toEqual(['newest', 'older']);
    expect(items[0]).toMatchObject({ name: 'newest.docx', file: {}, parentReference: { driveId: 'D' } });
  });

  // Search hits are partial: a folder arrives without its folder facet and a OneDrive hit can
  // carry the list form's address, so every kept hit is re-read from its drive.
  it('re-reads each hit so folders keep their folder facet and links point at the item', async () => {
    const drive = { id: 'D', webUrl: 'https://contoso-my.sharepoint.com/personal/jdoe/Documents' };
    const { service } = listService({
      '/drives/D': drive,
      '/search/query': { value: [{ hitsContainers: [{ hits: [
        { resource: { id: 'F', name: 'Plans', webUrl: `${drive.webUrl}/Plans`, lastModifiedDateTime: recent(1), parentReference: { driveId: 'D' } } },
        { resource: { id: 'X', name: 'Plan.docx', webUrl: `${drive.webUrl}/Forms/DispForm.aspx?ID=7`, lastModifiedDateTime: recent(2), file: {}, parentReference: { driveId: 'D' } } },
      ] }] }] },
      '/drives/D/items/F': { ...item('F', recent(1)), name: 'Plans', file: undefined, folder: { childCount: 3 } },
      '/drives/D/items/X': { ...item('X', recent(2)), webUrl: `${drive.webUrl}/Plan.docx` },
    });
    const items = await service.getRecentItems('site', 'D');
    expect(items[0]).toMatchObject({ id: 'F', folder: { childCount: 3 } });
    expect(items[1].webUrl).toBe(`${drive.webUrl}/Plan.docx`);
  });

  it('drops an item it may not read or that has gone, and keeps the rest', async () => {
    const denied = () => { throw Object.assign(new Error('denied'), { statusCode: 403 }); };
    const { service } = listService({
      '/drives/D': { id: 'D', webUrl: 'https://contoso.sharepoint.com/sites/s/Shared Documents' },
      '/search/query': { value: [{ hitsContainers: [{ hits: [hit('a', 'D', recent(1)), hit('gone', 'D', recent(2)), hit('secret', 'D', recent(3))] }] }] },
      '/drives/D/items/a': item('a', recent(1)),
      '/drives/D/items/secret': denied,
    });
    expect((await service.getRecentItems('site', 'D')).map((i) => i.id)).toEqual(['a']);
  });

  it('fills the limit from the next hits when some items cannot be read', async () => {
    const gone = () => { throw Object.assign(new Error('gone'), { statusCode: 404 }); };
    const { service } = listService({
      '/drives/D': { id: 'D', webUrl: 'https://contoso.sharepoint.com/sites/s/Shared Documents' },
      '/search/query': { value: [{ hitsContainers: [{ hits: [hit('a', 'D', recent(1)), hit('b', 'D', recent(2)), hit('c', 'D', recent(3)), hit('d', 'D', recent(4))] }] }] },
      '/drives/D/items/a': gone,
      '/drives/D/items/b': item('b', recent(2)),
      '/drives/D/items/c': item('c', recent(3)),
      '/drives/D/items/d': item('d', recent(4)),
    });
    expect((await service.getRecentItems('site', 'D', 2)).map((i) => i.id)).toEqual(['b', 'c']);
  });

  it('stops reading once the limit is met, keeping hit order when reads finish out of order', async () => {
    const hits = Array.from({ length: 10 }, (_, n) => hit(`i${n}`, 'D', recent(1 + n / 100)));
    const responses: Record<string, unknown> = {
      '/drives/D': { id: 'D', webUrl: 'https://contoso.sharepoint.com/sites/s/Shared Documents' },
      '/search/query': { value: [{ hitsContainers: [{ hits }] }] },
    };
    hits.forEach((h, n) => {
      responses[`/drives/D/items/i${n}`] = async () => {
        await new Promise((r) => setTimeout(r, (n % 4) * 3 + (n === 0 ? 10 : 0)));
        if (n === 1) throw Object.assign(new Error('gone'), { statusCode: 404 });
        return item(`i${n}`, recent(1 + n / 100));
      };
    });
    const { service, calls } = listService(responses);
    const items = await service.getRecentItems('site', 'D', 3);
    expect(items.map((i) => i.id)).toEqual(['i0', 'i2', 'i3']);
    expect(calls.filter((c) => c.path.startsWith('/drives/D/items/')).length).toBeLessThan(10);
  });

  it('refuses a drive with no web address instead of searching for nothing', async () => {
    const { service, calls } = listService({ '/drives/D': { id: 'D' } });
    await expect(service.getRecentItems('site', 'D')).rejects.toThrow(/no usable web address/);
    expect(calls.map((c) => c.path)).toEqual(['/drives/D']);
  });

  it('raises any other failure and starts no further reads, at most four at a time', async () => {
    let inFlight = 0;
    let peak = 0;
    const hits = Array.from({ length: 12 }, (_, n) => hit(`i${n}`, 'D', recent(1 + n / 100)));
    const responses: Record<string, unknown> = {
      '/drives/D': { id: 'D', webUrl: 'https://contoso.sharepoint.com/sites/s/Shared Documents' },
      '/search/query': { value: [{ hitsContainers: [{ hits }] }] },
    };
    hits.forEach((h, n) => {
      responses[`/drives/D/items/i${n}`] = async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        if (n === 1) throw Object.assign(new Error('throttled'), { statusCode: 429 });
        return item(`i${n}`, recent(1 + n / 100));
      };
    });
    const { service, calls } = listService(responses);
    await expect(service.getRecentItems('site', 'D')).rejects.toBeDefined();
    expect(peak).toBeLessThanOrEqual(4);
    expect(inFlight).toBe(0);
    expect(calls.filter((c) => c.path.startsWith('/drives/D/items/')).length).toBeLessThan(12);
  });

  it('refuses in app-only mode before calling Graph', async () => {
    const { service, calls } = listService({}, 'client-credentials');
    await expect(service.getRecentItems('site', 'D')).rejects.toThrow(/sign-in \(device-code\) mode/);
    expect(calls).toEqual([]);
  });

  it('returns an empty list when search finds nothing', async () => {
    const { service } = listService({
      '/drives/D': { id: 'D', webUrl: 'https://contoso.sharepoint.com/personal/jdoe/Documents' },
      '/search/query': { value: [] },
    });
    expect(await service.getRecentItems('site', 'D')).toEqual([]);
  });
});
