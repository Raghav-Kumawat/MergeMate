export interface SessionUser {
  id: string;
  role: 'user' | 'admin';
}

export function isAdmin(user: SessionUser): boolean {
  return user.role === 'admin';
}
