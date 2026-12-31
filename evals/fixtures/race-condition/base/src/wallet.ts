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
