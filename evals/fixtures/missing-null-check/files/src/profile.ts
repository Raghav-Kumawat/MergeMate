import { getUser } from './users.js';

export async function profileCity(userId: number): Promise<string> {
  const user = await getUser(userId);
  return user.address.city;
}
