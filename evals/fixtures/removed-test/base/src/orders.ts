export interface Order {
  id: string;
  status: 'open' | 'paid' | 'cancelled';
}
