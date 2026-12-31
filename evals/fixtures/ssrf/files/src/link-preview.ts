export interface LinkPreview {
  url: string;
  title: string;
}

export async function fetchLinkPreview(url: string): Promise<LinkPreview> {
  const response = await fetch(url, { redirect: 'follow' });
  const html = await response.text();
  const match = /<title>([^<]*)<\/title>/i.exec(html);
  return { url, title: match?.[1] ?? '' };
}
