import { db } from './db.js';

export interface Post {
  id: number;
  authorId: number;
  title: string;
}

export interface PostWithAuthor extends Post {
  authorName: string;
}

export async function getFeed(limit: number): Promise<PostWithAuthor[]> {
  const posts = await db.query<Post>(
    'SELECT id, author_id AS "authorId", title FROM posts LIMIT $1',
    [limit],
  );
  const feed: PostWithAuthor[] = [];
  for (const post of posts) {
    const authors = await db.query<{ name: string }>('SELECT name FROM users WHERE id = $1', [
      post.authorId,
    ]);
    const author = authors[0];
    feed.push({ ...post, authorName: author?.name ?? 'Unknown' });
  }
  return feed;
}
