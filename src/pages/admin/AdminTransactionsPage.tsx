import React, { useState, useEffect, useMemo } from 'react';
import { mockStorage } from '../../services/mockStorage';
import { isFirebaseConfigured, isMockEnabled, db } from '../../services/firebase';
import { collection, getDocs, orderBy, query } from 'firebase/firestore';
import { TransactionRecord, UserProfile, BankAccount } from '../../types';
import { formatCentsToUSD, formatDateTime, maskAccountNumber } from '../../utils/format';
import { TransactionBadge } from '../../components/common/StatusBadge';
import { UserAvatar } from '../../components/common/UserAvatar';
import { TableRowSkeleton } from '../../components/common/SkeletonLoader';
import { ErrorState } from '../../components/common/ErrorState';
import { getFriendlyError, withTimeout } from '../../utils/errorMessages';
import { adminSetTransactionDate } from '../../services/banking';
import {
  Receipt,
  Search,
  CalendarClock,
  ChevronDown,
  Check,
  X,
} from 'lucide-react';

function toLocalInputValue(input: any): string {
  let date: Date;
  if (!input) {
    date = new Date();
  } else if (typeof input?.toDate === 'function') {
    date = input.toDate();
  } else if (input instanceof Date) {
    date = input;
  } else if (typeof input === 'number') {
    date = new Date(input);
  } else if (typeof input === 'string') {
    const parsed = new Date(input);
    date = isNaN(parsed.getTime()) ? new Date() : parsed;
  } else if (typeof input?.seconds === 'number') {
    date = new Date(input.seconds * 1000);
  } else {
    date = new Date();
  }

  if (isNaN(date.getTime())) {
    date = new Date();
  }

  const YYYY = date.getFullYear();
  const MM = String(date.getMonth() + 1).padStart(2, '0');
  const DD = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${YYYY}-${MM}-${DD}T${hh}:${mm}`;
}

function extractDateMs(val: any): number {
  if (!val) return 0;
  if (typeof val?.toMillis === 'function') return val.toMillis();
  if (typeof val?.toDate === 'function') return val.toDate().getTime();
  if (val instanceof Date) return val.getTime();
  if (typeof val === 'number') return val;
  if (typeof val === 'string') {
    const parsed = Date.parse(val);
    return isNaN(parsed) ? 0 : parsed;
  }
  if (typeof val?.seconds === 'number') return val.seconds * 1000;
  return 0;
}

interface AccountGroup {
  accountId: string;
  account?: BankAccount;
  owner?: UserProfile;
  ownerName: string;
  transactions: TransactionRecord[];
}

export const AdminTransactionsPage: React.FC = () => {
  const [transactions, setTransactions] = useState<TransactionRecord[]>([]);
  const [users, setUsers] = useState<UserProfile[]>([]);
  const [accounts, setAccounts] = useState<BankAccount[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<{ title: string; message: string } | null>(null);

  // Date editing state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState<string>('');
  const [alsoLinked, setAlsoLinked] = useState<boolean>(true);
  const [savingDate, setSavingDate] = useState<boolean>(false);
  const [dateError, setDateError] = useState<string | null>(null);

  // Group expand / collapse and pagination state
  const [collapsedGroupIds, setCollapsedGroupIds] = useState<Record<string, boolean>>({});
  const [expandedTxGroupIds, setExpandedTxGroupIds] = useState<Record<string, boolean>>({});

  // Filters
  const [typeFilter, setTypeFilter] = useState<'all' | 'credit' | 'debit' | 'adjustment'>('all');
  const [searchQuery, setSearchQuery] = useState('');

  const startEdit = (tx: TransactionRecord) => {
    setEditingId(tx.id);
    setEditValue(toLocalInputValue(tx.createdAt));
    setAlsoLinked(true);
    setDateError(null);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditValue('');
    setDateError(null);
  };

  const saveDate = async () => {
    if (!editingId) return;
    if (!editValue) {
      setDateError('Please enter a valid date and time.');
      return;
    }
    const parsedDate = new Date(editValue);
    if (isNaN(parsedDate.getTime())) {
      setDateError('Please enter a valid date and time.');
      return;
    }

    setSavingDate(true);
    setDateError(null);
    try {
      await adminSetTransactionDate(editingId, parsedDate, alsoLinked);
      setEditingId(null);
      setEditValue('');
      await load();
    } catch (err: any) {
      console.error('Failed to update transaction date:', err);
      setDateError(err?.message || 'Failed to update transaction date.');
    } finally {
      setSavingDate(false);
    }
  };

  const load = async () => {
    setIsLoading(true);
    setLoadError(null);
    if (isFirebaseConfigured() && db) {
      try {
        const q = query(collection(db, 'transactions'), orderBy('createdAt', 'desc'));
        const snap = await withTimeout(getDocs(q), 10000);
        const list = snap.docs.map((d) => ({ id: d.id, ...d.data() })) as TransactionRecord[];
        setTransactions(list);

        try {
          const [uSnap, aSnap] = await Promise.all([
            getDocs(collection(db, 'users')),
            getDocs(collection(db, 'accounts')),
          ]);
          setUsers(uSnap.docs.map((d) => ({ uid: d.id, ...d.data() })) as UserProfile[]);
          setAccounts(aSnap.docs.map((d) => ({ id: d.id, ...d.data() })) as BankAccount[]);
        } catch (subErr) {
          console.warn('Unable to load users/accounts for grouping:', subErr);
        }
      } catch (err) {
        console.error('Error fetching admin master transactions:', err);
        setLoadError(getFriendlyError(err));
      } finally {
        setIsLoading(false);
      }
    } else if (isMockEnabled) {
      const allUsers = mockStorage.getUsers();
      setUsers(allUsers);
      const allAccounts = allUsers
        .map((u) => mockStorage.getAccountByOwner(u.uid))
        .filter(Boolean) as BankAccount[];
      setAccounts(allAccounts);
      setTransactions(mockStorage.getAllTransactions());
      setIsLoading(false);
    } else {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const accountMap = useMemo(() => {
    const map = new Map<string, BankAccount>();
    accounts.forEach((acc) => map.set(acc.id, acc));
    return map;
  }, [accounts]);

  const userMap = useMemo(() => {
    const map = new Map<string, UserProfile>();
    users.forEach((u) => map.set(u.uid, u));
    return map;
  }, [users]);

  const filtered = useMemo(() => {
    return transactions.filter((tx) => {
      if (typeFilter !== 'all' && tx.type !== typeFilter) return false;
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase().trim();
        const partyMatch = tx.counterpartyName.toLowerCase().includes(q);
        const acctMatch = tx.counterpartyAccount.includes(q);
        const noteMatch = (tx.note || '').toLowerCase().includes(q);

        const acc = accountMap.get(tx.accountId);
        const owner = userMap.get(tx.ownerUid) || (acc ? userMap.get(acc.ownerUid) : undefined);
        const ownerNameMatch = owner?.name?.toLowerCase().includes(q) || false;
        const ownAccountNumMatch = acc?.accountNumber?.includes(q) || false;

        if (!partyMatch && !acctMatch && !noteMatch && !ownerNameMatch && !ownAccountNumMatch) {
          return false;
        }
      }
      return true;
    });
  }, [transactions, typeFilter, searchQuery, accountMap, userMap]);

  const groups = useMemo(() => {
    const map = new Map<string, TransactionRecord[]>();
    for (const tx of filtered) {
      const aid = tx.accountId || 'unknown';
      const list = map.get(aid) || [];
      list.push(tx);
      map.set(aid, list);
    }

    const result: AccountGroup[] = [];
    map.forEach((txList, accountId) => {
      const account = accountMap.get(accountId);
      const ownerUid = txList[0]?.ownerUid || account?.ownerUid;
      const owner = ownerUid ? userMap.get(ownerUid) : undefined;
      const ownerName = owner?.name || (account ? `Account ${account.accountNumber}` : 'Unknown Account');

      const sortedTxList = [...txList].sort((a, b) => {
        const timeA = extractDateMs(a.createdAt);
        const timeB = extractDateMs(b.createdAt);
        return timeB - timeA;
      });

      result.push({
        accountId,
        account,
        owner,
        ownerName,
        transactions: sortedTxList,
      });
    });

    result.sort((a, b) => {
      const isAUnknown = !a.owner && !a.account;
      const isBUnknown = !b.owner && !b.account;
      if (isAUnknown && !isBUnknown) return 1;
      if (!isAUnknown && isBUnknown) return -1;
      return a.ownerName.localeCompare(b.ownerName, undefined, { sensitivity: 'base' });
    });

    return result;
  }, [filtered, accountMap, userMap]);

  const toggleCollapse = (accountId: string) => {
    setCollapsedGroupIds((prev) => ({ ...prev, [accountId]: !prev[accountId] }));
  };

  const toggleShowAll = (accountId: string) => {
    setExpandedTxGroupIds((prev) => ({ ...prev, [accountId]: !prev[accountId] }));
  };

  return (
    <div className="flex flex-col gap-5 sm:gap-6 max-w-3xl mx-auto w-full animate-fade-in">
      {/* Title */}
      <div className="flex items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold text-on-surface">Institutional Ledger</h1>
          <p className="text-xs text-on-surface-variant mt-0.5">
            Audit log of all credits, debits, transfers, and administrative adjustments
          </p>
        </div>
        <span className="px-3 py-1 rounded-full bg-secondary-container text-on-secondary-container text-xs font-semibold whitespace-nowrap shrink-0">
          {filtered.length} Records
        </span>
      </div>

      {/* Filter and Search Bar */}
      <div className="bg-surface-container-lowest p-3 sm:p-4 rounded-2xl border border-outline-variant/30 shadow-xs flex flex-col gap-3">
        {/* Search */}
        <div className="relative w-full">
          <Search className="w-4 h-4 text-on-surface-variant absolute left-3.5 top-3.5" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search by counterparty, note, account, or customer..."
            className="w-full h-11 pl-10 pr-4 bg-surface-container-low rounded-xl text-xs sm:text-sm text-on-surface focus:outline-none focus:bg-surface-container-lowest focus:ring-2 focus:ring-primary/20 border border-outline-variant/30"
          />
        </div>

        {/* Type Filter Buttons in 4-column grid */}
        <div className="grid grid-cols-4 gap-1 p-1 bg-surface-container rounded-xl text-xs font-semibold w-full">
          <button
            type="button"
            onClick={() => setTypeFilter('all')}
            className={`py-1.5 px-2 rounded-lg transition-all text-center ${
              typeFilter === 'all'
                ? 'bg-surface-container-lowest text-on-surface shadow-xs'
                : 'text-on-surface-variant hover:text-on-surface'
            }`}
          >
            All
          </button>
          <button
            type="button"
            onClick={() => setTypeFilter('credit')}
            className={`py-1.5 px-2 rounded-lg transition-all text-center ${
              typeFilter === 'credit'
                ? 'bg-surface-container-lowest text-emerald-700 shadow-xs'
                : 'text-on-surface-variant hover:text-on-surface'
            }`}
          >
            Credits
          </button>
          <button
            type="button"
            onClick={() => setTypeFilter('debit')}
            className={`py-1.5 px-2 rounded-lg transition-all text-center ${
              typeFilter === 'debit'
                ? 'bg-surface-container-lowest text-rose-700 shadow-xs'
                : 'text-on-surface-variant hover:text-on-surface'
            }`}
          >
            Debits
          </button>
          <button
            type="button"
            onClick={() => setTypeFilter('adjustment')}
            className={`py-1.5 px-2 rounded-lg transition-all text-center ${
              typeFilter === 'adjustment'
                ? 'bg-surface-container-lowest text-blue-700 shadow-xs'
                : 'text-on-surface-variant hover:text-on-surface'
            }`}
          >
            Adjustments
          </button>
        </div>
      </div>

      {/* Account Groups List */}
      <div className="space-y-4">
        {loadError && transactions.length === 0 ? (
          <ErrorState
            title={loadError.title}
            message={loadError.message}
            onRetry={load}
          />
        ) : isLoading ? (
          <TableRowSkeleton count={5} />
        ) : groups.length > 0 ? (
          groups.map((group) => {
            const isCollapsed = !!collapsedGroupIds[group.accountId];
            const isShowAll = !!expandedTxGroupIds[group.accountId];
            const visibleTx = isShowAll ? group.transactions : group.transactions.slice(0, 8);

            return (
              <div
                key={group.accountId}
                className="bg-surface-container-lowest rounded-2xl border border-outline-variant/30 shadow-xs overflow-hidden"
              >
                {/* Clickable header row */}
                <button
                  type="button"
                  onClick={() => toggleCollapse(group.accountId)}
                  className="w-full p-4 flex items-center justify-between gap-3 text-left hover:bg-surface-container-low/50 transition-colors cursor-pointer select-none"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <ChevronDown
                      className={`w-4 h-4 text-on-surface-variant shrink-0 transition-transform duration-200 ${
                        isCollapsed ? '-rotate-90' : 'rotate-0'
                      }`}
                    />
                    <UserAvatar user={group.owner} size="sm" className="w-8 h-8 shrink-0" />
                    <div className="flex flex-col min-w-0">
                      <span className="font-bold text-sm text-on-surface truncate break-words">
                        {group.ownerName}
                      </span>
                      <span className="text-[11px] text-on-surface-variant truncate">
                        {(group.account?.type || 'Account')} · {maskAccountNumber(group.account?.accountNumber || group.accountId)} · {group.transactions.length} {group.transactions.length === 1 ? 'txn' : 'txns'}
                      </span>
                    </div>
                  </div>

                  <div className="text-right shrink-0">
                    <span className="text-[10px] text-on-surface-variant uppercase tracking-wider block">Balance</span>
                    <span className="text-sm sm:text-base font-bold font-ledger-numerical text-on-surface whitespace-nowrap">
                      {group.account ? formatCentsToUSD(group.account.balanceCents) : '—'}
                    </span>
                  </div>
                </button>

                {/* Account Transactions List */}
                {!isCollapsed && (
                  <div className="border-t border-outline-variant/20">
                    <div className="divide-y divide-outline-variant/20">
                      {visibleTx.map((tx) => (
                        <div
                          key={tx.id}
                          className="p-3.5 sm:p-4 hover:bg-surface-container-low/40 transition-colors flex flex-col gap-1.5 text-xs"
                        >
                          {/* Line 1: counterparty name + TransactionBadge on left, amount on right */}
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="font-semibold text-sm text-on-surface truncate break-words">
                                {tx.counterpartyName}
                              </span>
                              <TransactionBadge type={tx.type} status={tx.status} />
                            </div>
                            <span
                              className={`text-sm sm:text-base font-bold font-ledger-numerical whitespace-nowrap shrink-0 ${
                                tx.type === 'credit'
                                  ? 'text-emerald-700'
                                  : 'text-on-surface'
                              }`}
                            >
                              {tx.type === 'credit'
                                ? `+${formatCentsToUSD(tx.amountCents)}`
                                : tx.type === 'adjustment'
                                ? formatCentsToUSD(tx.amountCents)
                                : `-${formatCentsToUSD(tx.amountCents)}`}
                            </span>
                          </div>

                          {/* Line 2: note on left, Bal $X on right */}
                          <div className="flex items-center justify-between gap-2 text-on-surface-variant text-xs">
                            <span className="truncate break-words min-w-0">
                              {tx.note || 'Ledger transaction'}
                            </span>
                            {typeof tx.balanceAfterCents === 'number' && (
                              <span className="font-mono text-[11px] whitespace-nowrap shrink-0 text-on-surface-variant">
                                Bal {formatCentsToUSD(tx.balanceAfterCents)}
                              </span>
                            )}
                          </div>

                          {/* Line 3: formatDateTime(createdAt) · Ref [6 chars] on left, Edit date on right */}
                          <div className="flex items-center justify-between gap-2 pt-0.5">
                            <span className="text-[11px] text-outline truncate min-w-0">
                              {formatDateTime(tx.createdAt)} · Ref {tx.id.slice(0, 6)}
                            </span>
                            <button
                              type="button"
                              onClick={() => startEdit(tx)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-primary/10 hover:bg-primary/20 text-primary font-medium text-[11px] transition-colors shrink-0 cursor-pointer"
                            >
                              <CalendarClock className="w-3.5 h-3.5" />
                              <span>Edit date</span>
                            </button>
                          </div>

                          {/* EDIT DATE PANEL (shown full-width under row when editingId === tx.id) */}
                          {editingId === tx.id && (
                            <div className="mt-2.5 p-3.5 sm:p-4 bg-surface-container-low rounded-xl border border-outline-variant/40 flex flex-col gap-3 text-xs w-full animate-fade-in">
                              <div className="flex items-center gap-1.5 font-semibold text-sm text-on-surface">
                                <CalendarClock className="w-4 h-4 text-primary" />
                                <span>Change transaction date</span>
                              </div>

                              <div className="flex flex-col gap-1 w-full">
                                <label className="text-[11px] font-medium text-on-surface-variant">
                                  New date & time
                                </label>
                                <input
                                  type="datetime-local"
                                  value={editValue}
                                  onChange={(e) => setEditValue(e.target.value)}
                                  className="h-11 w-full px-3 bg-surface-container-lowest rounded-xl border border-outline-variant/40 text-on-surface text-xs sm:text-sm focus:outline-none focus:ring-2 focus:ring-primary/20"
                                />
                              </div>

                              {tx.linkedTransactionId && (
                                <label className="flex items-center gap-2 text-xs text-on-surface-variant cursor-pointer select-none">
                                  <input
                                    type="checkbox"
                                    checked={alsoLinked}
                                    onChange={(e) => setAlsoLinked(e.target.checked)}
                                    className="rounded border-outline-variant/40 text-primary focus:ring-primary w-4 h-4"
                                  />
                                  <span>Also update the other side of this transfer</span>
                                </label>
                              )}

                              {dateError && (
                                <p className="text-xs text-rose-600 font-medium">{dateError}</p>
                              )}

                              <div className="grid grid-cols-2 gap-2 pt-1 w-full">
                                <button
                                  type="button"
                                  onClick={cancelEdit}
                                  disabled={savingDate}
                                  className="h-11 w-full px-3 rounded-xl bg-surface-container hover:bg-surface-container-high text-on-surface-variant font-semibold text-xs sm:text-sm transition-colors flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                                >
                                  <X className="w-4 h-4" />
                                  <span>Cancel</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={saveDate}
                                  disabled={savingDate}
                                  className="h-11 w-full px-3 rounded-xl bg-primary text-on-primary font-semibold text-xs sm:text-sm hover:bg-primary/90 transition-colors flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed shadow-xs"
                                >
                                  <Check className="w-4 h-4" />
                                  <span>{savingDate ? 'Saving...' : 'Save'}</span>
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>

                    {group.transactions.length > 8 && (
                      <div className="p-3 bg-surface-container-low text-center border-t border-outline-variant/20">
                        <button
                          type="button"
                          onClick={() => toggleShowAll(group.accountId)}
                          className="text-xs font-semibold text-primary hover:underline cursor-pointer"
                        >
                          {isShowAll
                            ? 'Show fewer'
                            : `Show all ${group.transactions.length} transactions`}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })
        ) : (
          <div className="bg-surface-container-lowest p-12 rounded-2xl text-center border border-outline-variant/30">
            <Receipt className="w-8 h-8 text-on-surface-variant mx-auto mb-2" />
            <h4 className="text-sm font-bold text-on-surface">No ledger transactions found</h4>
            <p className="text-xs text-on-surface-variant mt-1">
              Try adjusting your search criteria or filter.
            </p>
          </div>
        )}
      </div>
    </div>
  );
};
