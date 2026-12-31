export interface Wallet {
  id: string;
  credits: number;
}

const wallets = new Map<string, Wallet>();

export const db = {
  async getWallet(id: string): Promise<Wallet | undefined> {
    return wallets.get(id);
  },
  async saveWallet(wallet: Wallet): Promise<void> {
    wallets.set(wallet.id, wallet);
  },
};

export async function redeemCredits(walletId: string, cost: number): Promise<boolean> {
  const wallet = await db.getWallet(walletId);
  if (!wallet || wallet.credits < cost) {
    return false;
  }
  const next = wallet.credits - cost;
  await db.saveWallet({ ...wallet, credits: next });
  return true;
}
