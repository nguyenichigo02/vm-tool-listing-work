"use client";

import { Check, ChevronRight, Search } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

export interface StoreSwitcherOption {
  id: string;
  name: string;
  domain: string;
}

interface StoreSwitcherPanelProps {
  stores: StoreSwitcherOption[];
  selectedStore: StoreSwitcherOption | null;
  onChooseStore: (storeId: string) => void;
  storesLoading?: boolean;
  showRecentSection?: boolean;
  showRowChevron?: boolean;
  avatarColors?: string[];
}

export function StoreSwitcherPanel({
  stores,
  selectedStore,
  onChooseStore,
  storesLoading = false,
  showRecentSection = false,
  showRowChevron = false,
  avatarColors,
}: StoreSwitcherPanelProps) {
  const [query, setQuery] = useState("");
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const filteredStores = normalizedQuery
    ? stores.filter((store) =>
        `${store.name} ${store.domain}`.toLocaleLowerCase().includes(normalizedQuery),
      )
    : stores;

  const recentStores = showRecentSection ? filteredStores.slice(0, 3) : [];
  const allStores = showRecentSection ? filteredStores.slice(3) : filteredStores;

  return (
    <div style={storePanel}>
      <label style={storeSearch}>
        <Search size={16} />
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search stores..."
          aria-label="Search stores"
          style={storeSearchInput}
        />
      </label>
      {storesLoading ? (
        <div style={panelEmpty}>Loading stores...</div>
      ) : stores.length === 0 ? (
        <div style={panelEmpty}>No active stores yet.</div>
      ) : showRecentSection ? (
        filteredStores.length === 0 ? (
          <p style={noStoreResults}>No stores found.</p>
        ) : (
          <div style={storeList}>
            <PanelLabel>Recent stores</PanelLabel>
            {recentStores.map((store, index) => (
              <StoreRow
                key={store.id}
                store={store}
                index={index}
                selected={store.id === selectedStore?.id}
                onChooseStore={onChooseStore}
                showRowChevron={showRowChevron}
                avatarColors={avatarColors}
              />
            ))}
            {allStores.length > 0 && <PanelLabel>All stores</PanelLabel>}
            {allStores.map((store, index) => (
              <StoreRow
                key={store.id}
                store={store}
                index={index + 3}
                selected={store.id === selectedStore?.id}
                onChooseStore={onChooseStore}
                showRowChevron={showRowChevron}
                avatarColors={avatarColors}
              />
            ))}
          </div>
        )
      ) : (
        <>
          <PanelLabel>
            All stores <span style={storeCount}>{filteredStores.length}</span>
          </PanelLabel>
          <div style={storeList}>
            {filteredStores.length > 0 ? (
              filteredStores.map((store, index) => (
                <StoreRow
                  key={store.id}
                  store={store}
                  index={index}
                  selected={store.id === selectedStore?.id}
                  onChooseStore={onChooseStore}
                  showRowChevron={showRowChevron}
                  avatarColors={avatarColors}
                />
              ))
            ) : (
              <p style={noStoreResults}>No stores found.</p>
            )}
          </div>
        </>
      )}
      <Link href="/stores" style={viewAllStores}>
        View all stores <ChevronRight size={15} />
      </Link>
    </div>
  );
}

function StoreRow({
  store,
  index,
  selected,
  onChooseStore,
  showRowChevron,
  avatarColors,
}: {
  store: StoreSwitcherOption;
  index: number;
  selected: boolean;
  onChooseStore: (storeId: string) => void;
  showRowChevron: boolean;
  avatarColors?: string[];
}) {
  return (
    <button
      type="button"
      style={{ ...storeRow, background: selected ? "#f0faec" : "transparent" }}
      onClick={() => onChooseStore(store.id)}
    >
      <StoreAvatar name={store.name} index={index} colors={avatarColors} />
      <span style={{ minWidth: 0 }}>
        <strong style={storeName}>{store.name}</strong>
        <span style={storeDomain}>{store.domain}</span>
      </span>
      <span style={activeBadge}>Active</span>
      {selected ? (
        <Check size={16} color="#35a527" />
      ) : showRowChevron ? (
        <ChevronRight size={15} color="#98a2b3" />
      ) : (
        <span aria-hidden="true" />
      )}
    </button>
  );
}

function StoreAvatar({ name, index, colors }: { name: string; index: number; colors?: string[] }) {
  const palette = colors ?? ["#101828", "#f75f9d", "#202124", "#e9b872"];
  return (
    <span style={{ ...storeAvatar, background: palette[index % palette.length] }}>
      {name.slice(0, 2).toUpperCase()}
    </span>
  );
}

function PanelLabel({ children }: { children: React.ReactNode }) {
  return <div style={panelLabel}>{children}</div>;
}

const storePanel: React.CSSProperties = {
  position: "absolute",
  right: 0,
  top: 58,
  width: 410,
  zIndex: 20,
  border: "1px solid #dfe4ea",
  borderRadius: 12,
  background: "#fff",
  padding: 12,
  boxShadow: "0 24px 60px rgba(16, 24, 40, 0.16)",
};

const storeSearch: React.CSSProperties = {
  minHeight: 40,
  border: "1px solid #e4e7ec",
  borderRadius: 10,
  color: "#98a2b3",
  display: "flex",
  alignItems: "center",
  gap: 8,
  padding: "0 12px",
};

const storeSearchInput: React.CSSProperties = {
  border: "none",
  outline: "none",
  background: "transparent",
  color: "#101828",
  flex: 1,
  minWidth: 0,
  font: "inherit",
};

const panelLabel: React.CSSProperties = {
  margin: "14px 0 6px",
  color: "#667085",
  fontSize: 12,
  fontWeight: 700,
  textTransform: "uppercase",
  letterSpacing: "0.04em",
};

const storeCount: React.CSSProperties = {
  color: "#98a2b3",
  fontWeight: 600,
};

const storeList: React.CSSProperties = {
  maxHeight: 380,
  overflowY: "auto",
  paddingRight: 4,
};

const noStoreResults: React.CSSProperties = {
  margin: 0,
  padding: "18px 10px",
  color: "#667085",
  fontSize: 13,
  textAlign: "center",
};

const panelEmpty: React.CSSProperties = {
  minHeight: 74,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  color: "#667085",
  fontSize: 13,
};

const storeRow: React.CSSProperties = {
  width: "100%",
  minHeight: 58,
  border: "none",
  borderRadius: 10,
  display: "grid",
  gridTemplateColumns: "30px minmax(0, 1fr) auto 18px",
  gap: 10,
  alignItems: "center",
  padding: "8px 10px",
  textAlign: "left",
  cursor: "pointer",
};

const storeAvatar: React.CSSProperties = {
  width: 30,
  height: 30,
  borderRadius: 8,
  color: "#fff",
  display: "grid",
  placeItems: "center",
  fontSize: 10,
  fontWeight: 700,
  flexShrink: 0,
};

const storeName: React.CSSProperties = {
  display: "block",
  color: "#101828",
  fontSize: 13,
};

const storeDomain: React.CSSProperties = {
  display: "block",
  color: "#667085",
  marginTop: 2,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  fontSize: 12,
};

const activeBadge: React.CSSProperties = {
  border: "1px solid #b7e4b2",
  background: "#ecfdf3",
  color: "#2f7d32",
  borderRadius: 7,
  padding: "3px 9px",
  fontSize: 12,
  fontWeight: 600,
};

const viewAllStores: React.CSSProperties = {
  minHeight: 40,
  display: "flex",
  justifyContent: "center",
  alignItems: "center",
  gap: 8,
  borderTop: "1px solid #edf0f2",
  color: "#475467",
  textDecoration: "none",
  marginTop: 8,
  paddingTop: 10,
  fontSize: 13,
  fontWeight: 600,
};
