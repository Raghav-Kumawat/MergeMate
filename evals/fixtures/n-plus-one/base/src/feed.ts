import { db } from './db.js';

export interface Post {
  id: number;
  authorId: number;
  title: string;
}

export interface PostWithAuthor extends Post {
  authorName: string;
}
