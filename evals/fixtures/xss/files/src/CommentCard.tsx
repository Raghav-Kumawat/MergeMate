import React from 'react';

interface Comment {
  id: string;
  author: string;
  body: string;
}

export function CommentCard({ comment }: { comment: Comment }) {
  return (
    <article className="comment">
      <h3>{comment.author}</h3>
      <div dangerouslySetInnerHTML={{ __html: comment.body }} />
    </article>
  );
}
