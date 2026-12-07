/**
 * Banking Service for Emprise Finance
 * Handles Accounts, Transfers (atomic Firestore runTransaction), Ledgers, and Directory Lookups.
 */

import {
  collection,
  doc,
  addDoc,
  getDoc,
  getDocs,
  setDoc,
  query,
  where,
  orderBy,
  runTransaction,
  writeBatch,
  serverTimestamp,
  onSnapshot,
  increment,
  deleteDoc,
  Firestore,
  Timestamp,
} from 'firebase/firestore';
import { db, auth, isFirebaseConfigured, isMockEnabled } from './firebase';
import { mockStorage } from './mockStorage';
import {
  BankAccount,
  AccountDirectoryEntry,
  TransactionRecord,
  UserProfile,
  SignUpFormData,
  AccountType,
} from '../types';
import { generateAccountNumber } from '../utils/format';
import { hashPin } from '../utils/pin';
import { ROUTING_NUMBER, APP_NAME, ACH_PER_TRANSFER_LIMIT_CENTS, randomSettleAtMs } from '../config/brand';
import { isValidRoutingNumber, isOwnRoutingNumber } from '../utils/routing';
import { TransferAuthorization } from '../features/transfer-auth/types';

/**
 * Generates a verified unique 10-digit account number by checking accountDirectory first
 */
export async function getUniqueAccountNumber(activeDb: Firestore): Promise<string> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const candidate = generateAccountNumber();
    const dirDocRef = doc(activeDb, 'accountDirectory', candidate);
    const snap = await getDoc(dirDocRef);
    if (!snap.exists()) {
      return candidate;
    }
  }
  // High-entropy fallback if collisions occur
  return `48${Date.now().toString().slice(-8)}`;
}

/**
 * Fallback unique account number check for dev mock storage
 */
export function getUniqueAccountNumberMock(): string {
  for (let attempt = 0; attempt < 10; attempt++) {
    const candidate = generateAccountNumber();
    if (!mockStorage.lookupDirectory(candidate)) {
      return candidate;
    }
  }
  return `48${Date.now().toString().slice(-8)}`;
}

/**
 * Creates user, account, directory records, and opening transaction in Firestore after registration
 * using a SINGLE writeBatch.
 */
export async function createNewCustomerAccount(
  uid: string,
  formData: SignUpFormData
): Promise<{ user: UserProfile; account: BankAccount }> {
  const activeDb = db;
  if (!isFirebaseConfigured() || !activeDb) {
    if (isMockEnabled) {
      return mockStorage.createUser(formData);
    }
    throw new Error('Firebase is not configured. Live registration is disabled.');
  }

  const cleanUsername = formData.username.trim().toLowerCase();
  // 1. Ensure unique account number by checking accountDirectory first
  const accountNumber = await getUniqueAccountNumber(activeDb);
  const accountId = `acct_${uid}`;

  const userDoc: UserProfile = {
    uid,
    name: `${formData.firstName} ${formData.lastName}`.trim(),
    username: cleanUsername,
    email: formData.contactEmail.trim(),
    dob: formData.dob,
    phone: formData.phone,
    address: {
      street: formData.street,
      apt: formData.apt || '',
      city: formData.city,
      state: formData.state,
      zip: formData.zip,
    },
    role: 'customer',
    status: 'active',
    createdAt: serverTimestamp(),
  };

  const txRef = doc(collection(activeDb, 'transactions'));
  const accountDoc: BankAccount = {
    id: accountId,
    ownerUid: uid,
    accountNumber,
    type: (formData.accountType || 'Checking') as AccountType,
    balanceCents: 0,
    status: 'active',
    createdAt: serverTimestamp(),
    lastTransactionId: txRef.id,
  };

  const directoryDoc: AccountDirectoryEntry = {
    accountNumber,
    accountId,
    ownerName: userDoc.name,
    ownerUid: uid,
    status: 'active',
  };

  const openingTxDoc: Omit<TransactionRecord, 'id'> = {
    accountId,
    ownerUid: uid,
    type: 'credit',
    amountCents: 0,
    counterpartyName: 'Institutional Ledger Enrollment',
    counterpartyAccount: 'ACCOUNT-OPEN',
    note: 'Account opened with zero balance',
    balanceAfterCents: 0,
    status: 'cleared',
    createdAt: serverTimestamp(),
  };

  // 2. Write users/{uid}, accounts/{accountId}, accountDirectory/{accountNumber},
  // and opening transaction with a single writeBatch
  const batch = writeBatch(activeDb);
  batch.set(doc(activeDb, 'users', uid), userDoc);
  batch.set(doc(activeDb, 'accounts', accountId), accountDoc);
  batch.set(doc(activeDb, 'accountDirectory', accountNumber), directoryDoc);
  batch.set(txRef, openingTxDoc);
  await batch.commit();

  return { user: userDoc, account: accountDoc };
}

/**
 * Admin: Create a customer account, directory entry, and opening transaction using a SINGLE writeBatch
 */
export async function adminCreateCustomerAccount(params: {
  uid: string;
  name: string;
  username: string;
  email: string;
  dob: string;
  accountType: AccountType;
  openingCents: number;
}): Promise<{ user: UserProfile; account: BankAccount; accountNumber: string }> {
  const activeDb = db;
  if (!isFirebaseConfigured() || !activeDb) {
    if (isMockEnabled) {
      const res = mockStorage.adminCreateUser({
        name: params.name,
        username: params.username,
        email: params.email,
        dob: params.dob,
        accountType: params.accountType,
        openingBalanceCents: params.openingCents,
      });
      return { user: res.user, account: res.account, accountNumber: res.account.accountNumber };
    }
    throw new Error('Firebase is not configured. Live admin creation is disabled.');
  }

  const { uid, name, username, email, dob, accountType, openingCents } = params;
  const cleanUsername = username.trim().toLowerCase();

  // 1. Ensure unique account number by checking directory first
  const accountNumber = await getUniqueAccountNumber(activeDb);
  const accountId = `acct_${uid}`;

  const txRef = doc(collection(activeDb, 'transactions'));

  const userDoc: UserProfile = {
    uid,
    name: name.trim(),
    username: cleanUsername,
    email: email.trim(),
    dob,
    phone: '(555) 010-0000',
    address: { street: '120 Financial Plaza', city: 'Chicago', state: 'IL', zip: '60601' },
    role: 'customer',
    status: 'active',
    createdAt: serverTimestamp(),
  };

  const accountDoc: BankAccount = {
    id: accountId,
    ownerUid: uid,
    accountNumber,
    type: accountType,
    balanceCents: openingCents,
    status: 'active',
    createdAt: serverTimestamp(),
    lastTransactionId: txRef.id,
  };

  const directoryDoc: AccountDirectoryEntry = {
    accountNumber,
    accountId,
    ownerName: userDoc.name,
    ownerUid: uid,
    status: 'active',
  };

  const openingTxDoc: Omit<TransactionRecord, 'id'> = {
    accountId,
    ownerUid: uid,
    type: 'credit',
    amountCents: openingCents,
    counterpartyName: 'Institutional Opening Deposit',
    counterpartyAccount: 'LEDGER-START',
    note: openingCents > 0 ? 'Initial account opening funding' : 'Account opened',
    balanceAfterCents: openingCents,
    status: 'cleared',
    createdAt: serverTimestamp(),
  };

  // 2. Commit all 4 documents in a SINGLE writeBatch
  const batch = writeBatch(activeDb);
  batch.set(doc(activeDb, 'users', uid), userDoc);
  batch.set(doc(activeDb, 'accounts', accountId), accountDoc);
  batch.set(doc(activeDb, 'accountDirectory', accountNumber), directoryDoc);
  batch.set(txRef, openingTxDoc);
  await batch.commit();

  return { user: userDoc, account: accountDoc, accountNumber };
}

/**
 * Look up a recipient in accountDirectory by account number
 */
export async function lookupAccountDirectory(
  accountNumber: string
): Promise<AccountDirectoryEntry | null> {
  const clean = accountNumber.trim();
  if (!clean) return null;

  const activeDb = db;
  if (!isFirebaseConfigured() || !activeDb) {
    return isMockEnabled ? mockStorage.lookupDirectory(clean) : null;
  }

  try {
    const dirDoc = await getDoc(doc(activeDb, 'accountDirectory', clean));
    if (!dirDoc.exists()) return null;
    return dirDoc.data() as AccountDirectoryEntry;
  } catch (err) {
    console.error('Error looking up account directory:', err);
    return null;
  }
}

/**
 * Fetches user profile by UID
 */
export async function getUserProfile(uid: string): Promise<UserProfile | null> {
  const activeDb = db;
  if (!isFirebaseConfigured() || !activeDb) {
    return isMockEnabled ? mockStorage.getUserByUid(uid) : null;
  }

  try {
    const uDoc = await getDoc(doc(activeDb, 'users', uid));
    if (!uDoc.exists()) return null;
    return uDoc.data() as UserProfile;
  } catch (err) {
    console.error('Error fetching user profile:', err);
    return null;
  }
}

/**
 * Fetches bank account by owner UID
 */
export async function getAccountByOwner(uid: string): Promise<BankAccount | null> {
  const activeDb = db;
  if (!isFirebaseConfigured() || !activeDb) {
    return isMockEnabled ? mockStorage.getAccountByOwner(uid) : null;
  }

  try {
    const q = query(collection(activeDb, 'accounts'), where('ownerUid', '==', uid));
    const snap = await getDocs(q);
    if (snap.empty) return null;
    const first = snap.docs[0];
    return { id: first.id, ...first.data() } as BankAccount;
  } catch (err) {
    console.error('Error fetching account:', err);
    return null;
  }
}

/**
 * Real-time listener for customer bank account
 */
export function listenToAccount(
  accountId: string,
  onUpdate: (account: BankAccount | null) => void
): () => void {
  const activeDb = db;
  if (!isFirebaseConfigured() || !activeDb) {
    if (isMockEnabled) {
      const acct = mockStorage.getAccountById(accountId);
      onUpdate(acct);
      const handler = () => {
        onUpdate(mockStorage.getAccountById(accountId));
      };
      window.addEventListener('emprise_storage_updated', handler);
      return () => window.removeEventListener('emprise_storage_updated', handler);
    }
    onUpdate(null);
    return () => {};
  }

  const unsubscribe = onSnapshot(
    doc(activeDb, 'accounts', accountId),
    (snap) => {
      if (snap.exists()) {
        onUpdate({ id: snap.id, ...snap.data() } as BankAccount);
      } else {
        onUpdate(null);
      }
    },
    (err) => {
      console.error('Account listener error:', err);
    }
  );

  return unsubscribe;
}

/**
 * Real-time listener for customer bank account by owner UID
 */
export function listenToAccountByOwner(
  uid: string,
  onUpdate: (account: BankAccount | null) => void,
  onError?: (err: unknown) => void
): () => void {
  const activeDb = db;
  if (!isFirebaseConfigured() || !activeDb) {
    if (isMockEnabled) {
      const acct = mockStorage.getAccountByOwner(uid);
      onUpdate(acct);
      const handler = () => {
        onUpdate(mockStorage.getAccountByOwner(uid));
      };
      window.addEventListener('emprise_storage_updated', handler);
      return () => window.removeEventListener('emprise_storage_updated', handler);
    }
    onUpdate(null);
    return () => {};
  }

  const q = query(collection(activeDb, 'accounts'), where('ownerUid', '==', uid));
  const unsubscribe = onSnapshot(
    q,
    (snap) => {
      if (snap.empty) {
        onUpdate(null);
      } else {
        const first = snap.docs[0];
        onUpdate({ id: first.id, ...first.data() } as BankAccount);
      }
    },
    (err) => {
      console.error('Account listener error:', err);
      onError?.(err);
    }
  );

  return unsubscribe;
}

/**
 * Real-time listener for account transactions ledger
 */
export function listenToTransactions(
  accountId: string | undefined,
  onUpdate: (transactions: TransactionRecord[]) => void,
  onError?: (err: unknown) => void
): () => void {
  const activeDb = db;
  if (!isFirebaseConfigured() || !activeDb) {
    if (isMockEnabled) {
      const list = accountId
        ? mockStorage.getTransactionsForAccount(accountId)
        : mockStorage.getAllTransactions();
      onUpdate(list);
      const handler = () => {
        const updated = accountId
          ? mockStorage.getTransactionsForAccount(accountId)
          : mockStorage.getAllTransactions();
        onUpdate(updated);
      };
      window.addEventListener('emprise_storage_updated', handler);
      return () => window.removeEventListener('emprise_storage_updated', handler);
    }
    onUpdate([]);
    return () => {};
  }

  const currentUserUid = auth?.currentUser?.uid;
  if (!currentUserUid) {
    onUpdate([]);
    return () => {};
  }

  // Query by ownerUid so Firestore security rules succeed without requiring composite index
  const q = query(
    collection(activeDb, 'transactions'),
    where('ownerUid', '==', currentUserUid)
  );

  const unsubscribe = onSnapshot(
    q,
    (snap) => {
      const list: TransactionRecord[] = snap.docs.map((d) => ({
        id: d.id,
        ...d.data(),
      })) as TransactionRecord[];

      // Filter client-side by accountId if provided
      const filtered = accountId ? list.filter((tx) => tx.accountId === accountId) : list;

      // Sort client-side by createdAt descending (missing/pending values sort newest first)
      filtered.sort((a, b) => {
        const getMillis = (val: any): number => {
          if (!val) return Number.MAX_SAFE_INTEGER;
          if (typeof val.toMillis === 'function') return val.toMillis();
          if (typeof val.toDate === 'function') return val.toDate().getTime();
          if (val instanceof Date) return val.getTime();
          if (typeof val === 'number') return val;
          if (typeof val === 'string') {
            const parsed = new Date(val).getTime();
            if (!isNaN(parsed)) return parsed;
          }
          if (val.seconds !== undefined) {
            return val.seconds * 1000 + (val.nanoseconds || 0) / 1000000;
          }
          return Number.MAX_SAFE_INTEGER;
        };
        return getMillis(b.createdAt) - getMillis(a.createdAt);
      });

      onUpdate(filtered);
    },
    (err) => {
      console.error('Transactions query listener error:', err);
      onError?.(err);
    }
  );

  return unsubscribe;
}

/**
 * Verifies transfer authorization by writing to the Firestore `pinChecks` collection.
 * If this throws a Firestore 'permission-denied' error:
 *   - for 'pin' method, throws an Error with code 'WRONG_PIN'
 *   - for 'biometric' method, throws an Error with code 'BIOMETRIC_STALE'
 * If it throws a network-type error (unavailable, deadline-exceeded), throws code 'NETWORK'.
 * In mock mode, verifies against the mock-stored hash.
 */
export async function verifyTransferPin(auth: TransferAuthorization, uid: string): Promise<void> {
  const hash = auth.method === 'pin' ? await hashPin(auth.pin, uid) : auth.pinHash;

  const activeDb = db;
  if (!isFirebaseConfigured() || !activeDb) {
    if (isMockEnabled) {
      const storedHash = mockStorage.getPinHash(uid);
      if (!storedHash || storedHash !== hash) {
        if (auth.method === 'biometric') {
          const bioErr: any = new Error('Biometric authorization is stale. Please re-enter your PIN.');
          bioErr.code = 'BIOMETRIC_STALE';
          throw bioErr;
        }
        const err: any = new Error('Incorrect PIN.');
        err.code = 'WRONG_PIN';
        throw err;
      }
      return;
    }
    throw new Error('Firebase is not configured.');
  }

  try {
    await addDoc(collection(activeDb, 'pinChecks'), { uid, hash });
  } catch (err: any) {
    const errCode = (err?.code || '').toLowerCase();
    const errMsg = (err?.message || '').toLowerCase();

    if (err?.code === 'permission-denied' || errCode === 'permission-denied') {
      if (auth.method === 'biometric') {
        const bioErr: any = new Error('Biometric authorization is stale. Please re-enter your PIN.');
        bioErr.code = 'BIOMETRIC_STALE';
        throw bioErr;
      }
      const pinErr: any = new Error('Incorrect PIN.');
      pinErr.code = 'WRONG_PIN';
      throw pinErr;
    }

    if (
      errCode === 'unavailable' ||
      errCode === 'deadline-exceeded' ||
      errCode === 'auth/network-request-failed' ||
      errMsg.includes('unavailable') ||
      errMsg.includes('deadline-exceeded') ||
      errMsg.includes('offline') ||
      (typeof navigator !== 'undefined' && !navigator.onLine)
    ) {
      const netErr: any = new Error('Network problem. Check your network connection and try again.');
      netErr.code = 'NETWORK';
      throw netErr;
    }

    throw err;
  }
}

/**
 * Executes an atomic transfer using Firestore runTransaction with PIN verification proof.
 * All document reads (dirSnap, senderSnap, senderUserSnap) execute strictly before any updates or sets.
 * Crucially, recipient's account doc is NOT read (avoiding permission-denied under owner-read security rules)
 * and recipient's balance is updated via increment(amountCents).
 */
export async function executeTransferTransaction(params: {
  senderAccountId: string;
  senderUid: string;
  recipientAccountNumber: string;
  amountCents: number;
  note: string;
  authorization: TransferAuthorization;
}): Promise<{ senderNewBalanceCents: number; recipientName: string }> {
  const { senderAccountId, senderUid, recipientAccountNumber, amountCents, note, authorization } = params;

  const activeDb = db;
  if (!isFirebaseConfigured() || !activeDb) {
    if (isMockEnabled) {
      const result = await mockStorage.executeTransfer(params);
      window.dispatchEvent(new Event('emprise_storage_updated'));
      return result;
    }
    throw new Error('Firebase is not configured. Transfers require an active connection.');
  }

  const cleanRecipientAcct = recipientAccountNumber.trim();
  const pinHash = authorization.method === 'pin'
    ? await hashPin(authorization.pin, senderUid)
    : authorization.pinHash;

  try {
    return await runTransaction(activeDb, async (transaction) => {
      // -------------------------------------------------------------
      // PHASE 1: ALL READS (Must execute before any update/set)
      // -------------------------------------------------------------
      // 1. Read recipient directory entry
      const dirRef = doc(activeDb, 'accountDirectory', cleanRecipientAcct);
      const dirSnap = await transaction.get(dirRef);

      if (!dirSnap.exists()) {
        throw new Error('Recipient account number could not be found.');
      }

      const dirData = dirSnap.data() as AccountDirectoryEntry;
      if (dirData.status !== 'active') {
        throw new Error('Recipient account is currently disabled or closed.');
      }

      // 2. Read sender account (Only owner can read this account)
      const senderRef = doc(activeDb, 'accounts', senderAccountId);
      const senderSnap = await transaction.get(senderRef);

      if (!senderSnap.exists()) {
        throw new Error('Sender account not found.');
      }

      const senderData = senderSnap.data() as BankAccount;
      if (senderData.ownerUid !== senderUid) {
        throw new Error('Unauthorized transfer request.');
      }
      if (senderData.status !== 'active') {
        throw new Error('Your account is currently inactive.');
      }
      if (senderData.accountNumber === cleanRecipientAcct) {
        throw new Error('Self-transfer is not permitted.');
      }

      if (senderData.balanceCents < amountCents) {
        throw new Error(
          `Insufficient funds. Your available balance is $${(senderData.balanceCents / 100).toFixed(2)}.`
        );
      }

      // 3. Read sender user doc (BEFORE any writes) to resolve counterparty name
      const senderUserRef = doc(activeDb, 'users', senderUid);
      const senderUserSnap = await transaction.get(senderUserRef);
      const senderName = senderUserSnap.exists()
        ? (senderUserSnap.data() as UserProfile).name
        : 'Emprise Member';

      // NOTE: We do NOT read recipient's account doc.
      // Under Firestore security rules, customers can only read their own account doc.
      // Recipient's balance is incremented atomically in Phase 3.

      // -------------------------------------------------------------
      // PHASE 2: CALCULATIONS & REFERENCES
      // -------------------------------------------------------------
      const senderNewBalanceCents = senderData.balanceCents - amountCents;

      const senderTxRef = doc(collection(activeDb, 'transactions'));
      const recipientTxRef = doc(collection(activeDb, 'transactions'));
      const pinProofRef = doc(activeDb, 'pinProofs', senderTxRef.id);
      const recipientAccountRef = doc(activeDb, 'accounts', dirData.accountId);

      // Debit transaction for sender
      const senderTx: TransactionRecord = {
        id: senderTxRef.id,
        accountId: senderData.id,
        ownerUid: senderData.ownerUid,
        type: 'debit',
        amountCents,
        counterpartyName: dirData.ownerName,
        counterpartyAccount: cleanRecipientAcct,
        note: note.trim() || 'Direct Account Transfer',
        balanceAfterCents: senderNewBalanceCents,
        linkedTransactionId: recipientTxRef.id,
        status: 'cleared',
        transferType: 'internal',
        createdAt: serverTimestamp(),
      };

      // Credit transaction for recipient (balanceAfterCents is omitted because recipient balance is not read)
      const recipientTx: Omit<TransactionRecord, 'balanceAfterCents'> = {
        id: recipientTxRef.id,
        accountId: dirData.accountId,
        ownerUid: dirData.ownerUid,
        type: 'credit',
        amountCents,
        counterpartyName: senderName,
        counterpartyAccount: senderData.accountNumber,
        note: note.trim() || 'Incoming Transfer',
        linkedTransactionId: senderTxRef.id,
        status: 'cleared',
        transferType: 'internal',
        createdAt: serverTimestamp(),
      };

      // -------------------------------------------------------------
      // PHASE 3: ALL WRITES
      // -------------------------------------------------------------
      // 1. Update sender account with new balance and link to debit transaction ID
      transaction.update(senderRef, {
        balanceCents: senderNewBalanceCents,
        lastTransactionId: senderTxRef.id,
      });

      // 2. Increment recipient account balance atomically and link to credit transaction ID
      transaction.update(recipientAccountRef, {
        balanceCents: increment(amountCents),
        lastTransactionId: recipientTxRef.id,
      });

      // 3. Commit transactions
      transaction.set(senderTxRef, senderTx);
      transaction.set(recipientTxRef, recipientTx);

      // 4. Commit PIN Proof linking senderUid, hash, and senderTxRef.id
      transaction.set(pinProofRef, {
        uid: senderUid,
        hash: pinHash,
        createdAt: serverTimestamp(),
      });

      return {
        senderNewBalanceCents,
        recipientName: dirData.ownerName,
      };
    });
  } catch (err: any) {
    if (err?.code === 'permission-denied') {
      const permError: any = new Error('Transfer could not be completed. Please try again or contact support.');
      permError.code = 'TRANSFER_PERMISSION';
      throw permError;
    }
    throw err;
  }
}

/**
 * Executes an external ACH transfer to another US bank account.
 * Deducts funds from sender's account atomically, creates a pending debit record with routing & accountType,
 * and records the pinProof.
 */
export async function executeExternalTransfer(params: {
  senderUid: string;
  senderAccountId: string;
  recipientName: string;
  routingNumber: string;
  accountNumber: string;
  accountType: 'Checking' | 'Savings';
  amountCents: number;
  note?: string;
  memo?: string;
  authorization: TransferAuthorization;
}): Promise<{
  amountCents: number;
  newBalanceCents: number;
  recipientName: string;
  routingNumber: string;
  accountNumber: string;
  referenceId: string;
}> {
  const {
    senderUid,
    senderAccountId,
    recipientName,
    routingNumber,
    accountNumber,
    accountType,
    amountCents,
    note,
    memo,
    authorization,
  } = params;

  const finalNote = (memo || note || '').trim();

  // 1. Verify transfer PIN / Biometric assertion first
  await verifyTransferPin(authorization, senderUid);

  // 2. Validate parameters client-side
  const cleanRouting = routingNumber.trim();
  const cleanAccount = accountNumber.trim();
  const cleanName = recipientName.trim();

  if (!cleanName || cleanName.length < 2 || cleanName.length > 60) {
    throw new Error('Recipient name must be between 2 and 60 characters.');
  }

  if (!isValidRoutingNumber(cleanRouting)) {
    throw new Error('Invalid routing number. Check the 9 digits.');
  }

  if (isOwnRoutingNumber(cleanRouting)) {
    throw new Error('This routing number belongs to Emprise Finance. Please use same-bank transfer.');
  }

  if (cleanAccount.length < 4 || cleanAccount.length > 17 || !/^\d+$/.test(cleanAccount)) {
    throw new Error('Account number must be between 4 and 17 numeric digits.');
  }

  if (amountCents <= 0) {
    throw new Error('Please enter a valid transfer amount greater than $0.00.');
  }

  if (amountCents > ACH_PER_TRANSFER_LIMIT_CENTS) {
    throw new Error('ACH transfers are limited to $25,000.00 each.');
  }

  const activeDb = db;
  if (!isFirebaseConfigured() || !activeDb) {
    if (isMockEnabled) {
      const result = await mockStorage.executeExternalTransfer(params);
      window.dispatchEvent(new Event('emprise_storage_updated'));
      return result;
    }
    throw new Error('Firebase is not configured. Transfers require an active connection.');
  }

  const pinHash =
    authorization.method === 'pin'
      ? await hashPin(authorization.pin, senderUid)
      : authorization.pinHash;

  try {
    return await runTransaction(activeDb, async (transaction) => {
      // PHASE 1: READ
      const senderRef = doc(activeDb, 'accounts', senderAccountId);
      const senderSnap = await transaction.get(senderRef);

      if (!senderSnap.exists()) {
        throw new Error('Sender account not found.');
      }

      const senderData = senderSnap.data() as BankAccount;
      if (senderData.ownerUid !== senderUid) {
        throw new Error('Unauthorized transfer request.');
      }
      if (senderData.status !== 'active') {
        throw new Error('Your account is currently inactive.');
      }

      if (senderData.balanceCents < amountCents) {
        throw new Error(
          `Insufficient funds. Your available balance is $${(senderData.balanceCents / 100).toFixed(2)}.`
        );
      }

      // PHASE 2: CALCULATIONS & REFERENCES
      const newBalance = senderData.balanceCents - amountCents;
      const txRef = doc(collection(activeDb, 'transactions'));
      const pinProofRef = doc(activeDb, 'pinProofs', txRef.id);

      const txDoc: TransactionRecord = {
        id: txRef.id,
        accountId: senderData.id,
        ownerUid: senderData.ownerUid,
        type: 'debit',
        amountCents,
        counterpartyName: cleanName,
        counterpartyAccount: cleanAccount,
        note: finalNote || 'ACH External Transfer',
        balanceAfterCents: newBalance,
        status: 'pending',
        transferType: 'ach',
        routingNumber: cleanRouting,
        accountType,
        settleAt: Timestamp.fromMillis(randomSettleAtMs()),
        createdAt: serverTimestamp(),
      };

      // PHASE 3: WRITES
      transaction.update(senderRef, {
        balanceCents: newBalance,
        lastTransactionId: txRef.id,
      });

      transaction.set(txRef, txDoc);

      transaction.set(pinProofRef, {
        uid: senderUid,
        hash: pinHash,
        createdAt: serverTimestamp(),
      });

      return {
        amountCents,
        newBalanceCents: newBalance,
        recipientName: cleanName,
        routingNumber: cleanRouting,
        accountNumber: cleanAccount,
        referenceId: txRef.id,
      };
    });
  } catch (err: any) {
    if (err?.code === 'permission-denied') {
      const permError: any = new Error('Transfer could not be completed. Please try again or contact support.');
      permError.code = 'TRANSFER_PERMISSION';
      throw permError;
    }
    throw err;
  }
}

/**
 * Admin: Update transaction creation date
 */
export async function adminSetTransactionDate(
  txId: string,
  newDate: Date,
  includeLinked = true
): Promise<void> {
  const activeDb = db;
  if (!isFirebaseConfigured() || !activeDb) {
    if (isMockEnabled) {
      mockStorage.setTransactionDate(txId, newDate, includeLinked);
      window.dispatchEvent(new Event('emprise_storage_updated'));
      return;
    }
    throw new Error('Firebase is not configured.');
  }

  const txRef = doc(activeDb, 'transactions', txId);
  const txSnap = await getDoc(txRef);
  if (!txSnap.exists()) {
    throw new Error('Transaction not found.');
  }

  const txData = txSnap.data();
  const batch = writeBatch(activeDb);
  const newTimestamp = Timestamp.fromDate(newDate);

  batch.update(txRef, { createdAt: newTimestamp });

  if (includeLinked && txData.linkedTransactionId) {
    const linkedRef = doc(activeDb, 'transactions', txData.linkedTransactionId);
    batch.update(linkedRef, { createdAt: newTimestamp });
  }

  await batch.commit();
}

/**
 * Admin: Update customer status ("active" | "disabled" | "closed")
 */
export async function updateCustomerStatus(
  uid: string,
  newStatus: 'active' | 'disabled' | 'closed'
): Promise<void> {
  const activeDb = db;
  if (!isFirebaseConfigured() || !activeDb) {
    if (isMockEnabled) {
      mockStorage.setUserStatus(uid, newStatus);
      window.dispatchEvent(new Event('emprise_storage_updated'));
      return;
    }
    throw new Error('Firebase is not configured.');
  }

  // Find account
  const q = query(collection(activeDb, 'accounts'), where('ownerUid', '==', uid));
  const snap = await getDocs(q);

  await setDoc(doc(activeDb, 'users', uid), { status: newStatus }, { merge: true });

  if (!snap.empty) {
    const acctDoc = snap.docs[0];
    const acctData = acctDoc.data() as BankAccount;
    await setDoc(doc(activeDb, 'accounts', acctDoc.id), { status: newStatus }, { merge: true });
    await setDoc(doc(activeDb, 'accountDirectory', acctData.accountNumber), { status: newStatus }, { merge: true });
  }
}

/**
 * Admin: Edit balance with required note and write adjustment transaction
 */
export async function editCustomerBalance(
  accountId: string,
  amountCents: number,
  direction: 'add' | 'deduct',
  note: string
): Promise<{ newBalanceCents: number }> {
  const activeDb = db;
  if (!isFirebaseConfigured() || !activeDb) {
    if (isMockEnabled) {
      const res = mockStorage.adjustBalance(accountId, amountCents, direction, note);
      window.dispatchEvent(new Event('emprise_storage_updated'));
      return res;
    }
    throw new Error('Firebase is not configured.');
  }

  return await runTransaction(activeDb, async (transaction) => {
    const acctRef = doc(activeDb, 'accounts', accountId);
    const snap = await transaction.get(acctRef);

    if (!snap.exists()) throw new Error('Account does not exist');
    const acct = snap.data() as BankAccount;
    if (acct.status !== 'active') throw new Error('Cannot adjust balance on inactive account');

    const delta = direction === 'add' ? amountCents : -amountCents;
    const newBalanceCents = acct.balanceCents + delta;

    if (newBalanceCents < 0) {
      throw new Error('Deduction would result in a negative balance.');
    }

    const txRef = doc(collection(activeDb, 'transactions'));
    const isAdd = direction === 'add';
    const txDoc: Omit<TransactionRecord, 'id'> = {
      accountId: acct.id,
      ownerUid: acct.ownerUid,
      type: isAdd ? 'credit' : 'debit',
      amountCents: Math.abs(delta),
      counterpartyName: APP_NAME,
      counterpartyAccount: 'BANK',
      note: note.trim() || (isAdd ? 'Bank credit' : 'Bank debit'),
      balanceAfterCents: newBalanceCents,
      status: 'cleared',
      createdAt: serverTimestamp(),
    };

    transaction.update(acctRef, {
      balanceCents: newBalanceCents,
      lastTransactionId: txRef.id,
    });
    transaction.set(txRef, txDoc);
    return { newBalanceCents };
  });
}

// Aliases for page compatibility
export const getCustomerAccount = getAccountByOwner;
export const subscribeToAccount = listenToAccount;
export const subscribeToAccountByOwner = listenToAccountByOwner;
export const subscribeToTransactions = listenToTransactions;

async function runInChunks<T>(items: T[], chunkSize: number, fn: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += chunkSize) {
    const chunk = items.slice(i, i + chunkSize);
    await Promise.all(chunk.map((item) => fn(item)));
  }
}

/**
 * Permanently deletes a closed customer account and cleans up all associated records.
 * Transactions owned by other customers referencing this customer are preserved.
 */
export async function permanentlyDeleteCustomer(uid: string): Promise<{ deletedTransactions: number }> {
  const activeDb = db;
  if (!isFirebaseConfigured() || !activeDb) {
    if (isMockEnabled) {
      return mockStorage.permanentlyDeleteUser(uid);
    }
    throw new Error('Firebase is not configured.');
  }

  // a. Refuse if uid equals the signed-in admin's own uid
  const currentAdminUid = auth?.currentUser?.uid;
  if (currentAdminUid && currentAdminUid === uid) {
    throw new Error('You cannot delete your own admin account.');
  }

  // Read users/{uid}
  const userRef = doc(activeDb, 'users', uid);
  const userSnap = await getDoc(userRef);
  if (userSnap.exists()) {
    const userData = userSnap.data() as UserProfile;
    if (userData.role === 'admin') {
      throw new Error('Admin accounts cannot be deleted.');
    }
    if (userData.status !== 'closed') {
      throw new Error('Only closed accounts can be permanently deleted.');
    }
  }
  // If the users document does not exist, continue with cleanup (retry of half-finished delete)

  // b. getDocs(query(collection(db,'accounts'), where('ownerUid','==',uid))) to collect account ids and account numbers
  const accountsSnap = await getDocs(
    query(collection(activeDb, 'accounts'), where('ownerUid', '==', uid))
  );
  const accountIds: string[] = [];
  const accountNumbers: string[] = [];
  accountsSnap.forEach((d) => {
    accountIds.push(d.id);
    const data = d.data() as BankAccount;
    if (data.accountNumber) {
      accountNumbers.push(data.accountNumber);
    }
  });

  // c. getDocs(query(collection(db,'transactions'), where('ownerUid','==',uid))) to collect customer's own transaction records
  const txSnap = await getDocs(
    query(collection(activeDb, 'transactions'), where('ownerUid', '==', uid))
  );
  const txDocRefs = txSnap.docs.map((d) => d.ref);

  // d. Delete with deleteDoc, running up to 10 at a time with Promise.all:
  // 1. Every transaction found in step c
  await runInChunks(txDocRefs, 10, async (ref) => {
    await deleteDoc(ref);
  });

  // 2. accountDirectory/{accountNumber} for each account number
  await runInChunks(accountNumbers, 10, async (accNum) => {
    try {
      await deleteDoc(doc(activeDb, 'accountDirectory', accNum));
    } catch {
      // ignore not found
    }
  });

  // 3. each accounts/{id}
  await runInChunks(accountIds, 10, async (acctId) => {
    await deleteDoc(doc(activeDb, 'accounts', acctId));
  });

  // 4. pins/{uid}, pinAttempts/{uid} and profilePhotos/{uid} (ignore not-found)
  const secondaryCollections = ['pins', 'pinAttempts', 'profilePhotos'];
  await Promise.all(
    secondaryCollections.map(async (collName) => {
      try {
        await deleteDoc(doc(activeDb, collName, uid));
      } catch {
        // ignore not found
      }
    })
  );

  // e. Delete users/{uid} LAST so if anything fails earlier, user card remains visible to retry
  await deleteDoc(userRef);

  // f. Return number of transactions deleted
  return { deletedTransactions: txDocRefs.length };
}

