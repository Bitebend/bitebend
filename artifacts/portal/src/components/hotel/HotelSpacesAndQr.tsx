import { useState, useEffect, useCallback, useMemo } from "react";
import { Link } from "wouter";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import type {
  HotelFloor,
  HotelOverviewResponse,
  HotelRoom,
  RestaurantSummary,
  RestaurantTable,
} from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  BedDouble,
  Building2,
  Check,
  Copy,
  Download,
  ExternalLink,
  Loader2,
  Pencil,
  Plus,
  Power,
  Printer,
  QrCode,
  RefreshCw,
  Trash2,
  UtensilsCrossed,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { QRCodeCanvas } from "qrcode.react";

interface HotelSpacesAndQrProps {
  restaurant: RestaurantSummary;
  tables: RestaurantTable[];
  onRefreshTables: () => Promise<void>;
  buildQRLabelPNG: (opts: { url: string; restaurantName: string }) => Promise<string>;
  printQRLabel: (opts: { url: string; restaurantName: string }) => Promise<boolean>;
}

export function HotelSpacesAndQr({
  restaurant,
  tables,
  onRefreshTables,
  buildQRLabelPNG,
  printQRLabel,
}: HotelSpacesAndQrProps) {
  const [overview, setOverview] = useState<HotelOverviewResponse | null>(null);
  const [loadingOverview, setLoadingOverview] = useState(true);

  // Common QR states
  const [copiedCommon, setCopiedCommon] = useState(false);
  const [downloadingCommon, setDownloadingCommon] = useState(false);
  const [printingCommon, setPrintingCommon] = useState(false);

  // Floor dialog state
  const [floorDialogOpen, setFloorDialogOpen] = useState(false);
  const [editingFloor, setEditingFloor] = useState<HotelFloor | null>(null);
  const [floorName, setFloorName] = useState("");
  const [floorNumber, setFloorNumber] = useState("1");
  const [savingFloor, setSavingFloor] = useState(false);

  // Room dialog state
  const [roomDialogOpen, setRoomDialogOpen] = useState(false);
  const [editingRoom, setEditingRoom] = useState<HotelRoom | null>(null);
  const [roomFloorId, setRoomFloorId] = useState("");
  const [roomNumber, setRoomNumber] = useState("");
  const [roomType, setRoomType] = useState("");
  const [savingRoom, setSavingRoom] = useState(false);

  // Add Dining Table state
  const [newTableNumber, setNewTableNumber] = useState("");
  const [formArea, setFormArea] = useState("");
  const [showNewAreaInput, setShowNewAreaInput] = useState(false);
  const [newAreaInput, setNewAreaInput] = useState("");
  const [addingTable, setAddingTable] = useState(false);

  // Edit Dining Table modal
  const [editingTable, setEditingTable] = useState<RestaurantTable | null>(null);
  const [editTableNumber, setEditTableNumber] = useState("");
  const [editTableArea, setEditTableArea] = useState("");
  const [savingTable, setSavingTable] = useState(false);

  // Rename Dining Area modal
  const [renamingAreaFrom, setRenamingAreaFrom] = useState<string | null>(null);
  const [renamingAreaTo, setRenamingAreaTo] = useState("");
  const [savingAreaRename, setSavingAreaRename] = useState(false);

  // Table QR Preview modal
  const [qrTable, setQrTable] = useState<RestaurantTable | null>(null);
  const [copiedTableQr, setCopiedTableQr] = useState(false);
  const [regeneratingQrId, setRegeneratingQrId] = useState<number | null>(null);
  const [downloadingTableQr, setDownloadingTableQr] = useState(false);
  const [printingTableQr, setPrintingTableQr] = useState(false);

  const loadOverview = useCallback(async () => {
    try {
      const data = await apiFetch<HotelOverviewResponse>("/owner/hotel/overview");
      setOverview(data);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load hotel spaces");
    } finally {
      setLoadingOverview(false);
    }
  }, []);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const slug = encodeURIComponent((restaurant.slug ?? String(restaurant.id)).toLowerCase());
  const commonQrUrl = overview?.commonQrUrl ?? `https://menu.bitebend.in/hotel/${slug}`;

  const getTableMenuUrl = (tableId: number) =>
    `${commonQrUrl.replace(/\/+$/, "")}/table/${tableId}`;

  // Common QR actions
  const handleCopyCommon = async () => {
    await navigator.clipboard.writeText(commonQrUrl);
    setCopiedCommon(true);
    setTimeout(() => setCopiedCommon(false), 2000);
  };

  const handleDownloadCommon = async () => {
    setDownloadingCommon(true);
    try {
      const dataUrl = await buildQRLabelPNG({ url: commonQrUrl, restaurantName: restaurant.name });
      const link = document.createElement("a");
      link.download = `hotel-common-qr-${restaurant.id}.png`;
      link.href = dataUrl;
      link.click();
    } finally {
      setDownloadingCommon(false);
    }
  };

  const handlePrintCommon = async () => {
    setPrintingCommon(true);
    try {
      const opened = await printQRLabel({ url: commonQrUrl, restaurantName: restaurant.name });
      if (!opened) {
        toast.error("Pop-up blocked. Please allow pop-ups to print the QR label.");
      }
    } finally {
      setPrintingCommon(false);
    }
  };

  // Floor actions
  const openAddFloor = () => {
    setEditingFloor(null);
    setFloorName("");
    setFloorNumber(String((overview?.floors.length ?? 0) + 1));
    setFloorDialogOpen(true);
  };

  const openEditFloor = (floor: HotelFloor) => {
    setEditingFloor(floor);
    setFloorName(floor.name);
    setFloorNumber(String(floor.floorNumber));
    setFloorDialogOpen(true);
  };

  const handleSaveFloor = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!floorName.trim()) return;
    setSavingFloor(true);
    try {
      const num = parseInt(floorNumber, 10);
      if (editingFloor) {
        await apiFetch(`/owner/hotel/floors/${editingFloor.id}`, {
          method: "PATCH",
          body: JSON.stringify({
            name: floorName.trim(),
            floorNumber: Number.isNaN(num) ? editingFloor.floorNumber : num,
          }),
        });
        toast.success("Floor updated");
      } else {
        await apiFetch("/owner/hotel/floors", {
          method: "POST",
          body: JSON.stringify({
            name: floorName.trim(),
            floorNumber: Number.isNaN(num) ? 0 : num,
          }),
        });
        toast.success("Floor added");
      }
      setFloorDialogOpen(false);
      await loadOverview();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save floor");
    } finally {
      setSavingFloor(false);
    }
  };

  const handleToggleFloorActive = async (floor: HotelFloor) => {
    try {
      await apiFetch(`/owner/hotel/floors/${floor.id}`, {
        method: "PATCH",
        body: JSON.stringify({ isActive: !floor.isActive }),
      });
      toast.success(floor.isActive ? "Floor disabled" : "Floor enabled");
      await loadOverview();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update floor");
    }
  };

  const handleDeleteFloor = async (floor: HotelFloor) => {
    if (!confirm(`Delete floor "${floor.name}"?`)) return;
    try {
      await apiFetch(`/owner/hotel/floors/${floor.id}`, { method: "DELETE" });
      toast.success("Floor deleted");
      await loadOverview();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Cannot delete floor");
    }
  };

  // Room actions
  const openAddRoom = (presetFloorId?: number) => {
    setEditingRoom(null);
    setRoomFloorId(String(presetFloorId ?? overview?.floors[0]?.id ?? ""));
    setRoomNumber("");
    setRoomType("");
    setRoomDialogOpen(true);
  };

  const openEditRoom = (room: HotelRoom) => {
    setEditingRoom(room);
    setRoomFloorId(String(room.floorId));
    setRoomNumber(room.roomNumber);
    setRoomType(room.roomType ?? "");
    setRoomDialogOpen(true);
  };

  const handleSaveRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!roomFloorId || !roomNumber.trim()) return;
    setSavingRoom(true);
    try {
      if (editingRoom) {
        await apiFetch(`/owner/hotel/rooms/${editingRoom.id}`, {
          method: "PATCH",
          body: JSON.stringify({
            floorId: parseInt(roomFloorId, 10),
            roomNumber: roomNumber.trim(),
            roomType: roomType.trim() || null,
          }),
        });
        toast.success("Room updated");
      } else {
        await apiFetch("/owner/hotel/rooms", {
          method: "POST",
          body: JSON.stringify({
            floorId: parseInt(roomFloorId, 10),
            roomNumber: roomNumber.trim(),
            roomType: roomType.trim() || null,
          }),
        });
        toast.success("Room added");
      }
      setRoomDialogOpen(false);
      await loadOverview();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save room");
    } finally {
      setSavingRoom(false);
    }
  };

  const handleToggleRoomActive = async (room: HotelRoom) => {
    try {
      await apiFetch(`/owner/hotel/rooms/${room.id}`, {
        method: "PATCH",
        body: JSON.stringify({ isActive: !room.isActive }),
      });
      toast.success(room.isActive ? "Room deactivated" : "Room activated");
      await loadOverview();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update room");
    }
  };

  const handleDeleteRoom = async (room: HotelRoom) => {
    if (!confirm(`Delete Room ${room.roomNumber}?`)) return;
    try {
      await apiFetch(`/owner/hotel/rooms/${room.id}`, { method: "DELETE" });
      toast.success("Room deleted");
      await loadOverview();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Cannot delete room");
    }
  };

  // Dining Area & Table actions
  const existingAreas = useMemo(
    () => Array.from(new Set(tables.map((t) => t.area).filter((a): a is string => !!a))),
    [tables],
  );

  const areaGroups = useMemo(
    () =>
      tables.reduce<Record<string, RestaurantTable[]>>((acc, t) => {
        const key = t.area ?? "__none__";
        if (!acc[key]) acc[key] = [];
        acc[key].push(t);
        return acc;
      }, {}),
    [tables],
  );

  const sortedAreaKeys = useMemo(
    () =>
      Object.keys(areaGroups).sort((a, b) =>
        a === "__none__" ? 1 : b === "__none__" ? -1 : a.localeCompare(b),
      ),
    [areaGroups],
  );

  const handleAddTable = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTableNumber.trim()) return;
    const area = showNewAreaInput ? newAreaInput.trim() : formArea.trim();
    setAddingTable(true);
    try {
      await apiFetch("/owner/tables", {
        method: "POST",
        body: JSON.stringify({
          tableNumber: newTableNumber.trim(),
          area: area || undefined,
        }),
      });
      setNewTableNumber("");
      if (showNewAreaInput && newAreaInput.trim()) {
        setFormArea(newAreaInput.trim());
        setShowNewAreaInput(false);
        setNewAreaInput("");
      }
      toast.success("Dining table added");
      await onRefreshTables();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to add table");
    } finally {
      setAddingTable(false);
    }
  };

  const openEditTable = (table: RestaurantTable) => {
    setEditingTable(table);
    setEditTableNumber(table.tableNumber);
    setEditTableArea(table.area ?? "");
  };

  const handleSaveTable = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingTable || !editTableNumber.trim()) return;
    setSavingTable(true);
    try {
      await apiFetch(`/owner/tables/${editingTable.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          tableNumber: editTableNumber.trim(),
          area: editTableArea.trim() || null,
        }),
      });
      toast.success("Table updated");
      setEditingTable(null);
      await onRefreshTables();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update table");
    } finally {
      setSavingTable(false);
    }
  };

  const handleToggleTableActive = async (table: RestaurantTable) => {
    const nextActive = table.isActive === false;
    try {
      await apiFetch(`/owner/tables/${table.id}`, {
        method: "PATCH",
        body: JSON.stringify({ isActive: nextActive }),
      });
      toast.success(nextActive ? `Table ${table.tableNumber} enabled` : `Table ${table.tableNumber} disabled`);
      await onRefreshTables();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update table status");
    }
  };

  const handleDeleteTable = async (table: RestaurantTable) => {
    if (!confirm(`Delete Table ${table.tableNumber}?`)) return;
    try {
      await apiFetch(`/owner/tables/${table.id}`, { method: "DELETE" });
      toast.success("Table deleted");
      await onRefreshTables();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to delete table");
    }
  };

  const handleRenameArea = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renamingAreaFrom || !renamingAreaTo.trim()) return;
    setSavingAreaRename(true);
    try {
      await apiFetch("/owner/tables/areas/rename", {
        method: "PATCH",
        body: JSON.stringify({
          fromArea: renamingAreaFrom,
          toArea: renamingAreaTo.trim(),
        }),
      });
      toast.success(`Renamed "${renamingAreaFrom}" to "${renamingAreaTo.trim()}"`);
      if (formArea === renamingAreaFrom) setFormArea(renamingAreaTo.trim());
      setRenamingAreaFrom(null);
      setRenamingAreaTo("");
      await onRefreshTables();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to rename dining area");
    } finally {
      setSavingAreaRename(false);
    }
  };

  const handleRegenerateTableQr = async (table: RestaurantTable) => {
    setRegeneratingQrId(table.id);
    try {
      const updated = await apiFetch<RestaurantTable>(`/owner/tables/${table.id}/qr`, {
        method: "POST",
      });
      setQrTable(updated);
      await onRefreshTables();
      toast.success(`QR refreshed for Table ${table.tableNumber}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to regenerate table QR");
    } finally {
      setRegeneratingQrId(null);
    }
  };

  return (
    <div className="p-4 md:p-6 lg:p-8 max-w-5xl mx-auto space-y-8">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Spaces &amp; QR</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            Configure Room Service spaces (Common Hotel QR, floors &amp; rooms) and Table Dine-in spaces (dining areas, tables &amp; table QRs).
          </p>
        </div>
        <Link href="/restaurant/hotel">
          <Button size="sm" variant="outline" className="shrink-0 border-sky-200 text-sky-700 hover:bg-sky-50">
            <BedDouble className="w-4 h-4 mr-1.5" />
            Stays, Check-In &amp; Amenities
          </Button>
        </Link>
      </div>

      {/* Common Hotel QR Card */}
      <div className="bg-card border border-border rounded-2xl overflow-hidden">
        <div className="bg-gradient-to-r from-sky-600 to-blue-600 px-5 py-4 text-white flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="flex items-center gap-2">
              <QrCode className="w-5 h-5" />
              <h2 className="font-bold text-base">Common Hotel QR Code</h2>
            </div>
            <p className="text-sky-100 text-xs mt-0.5">
              One shared QR code for all guest rooms — no per-room QR codes required.
            </p>
          </div>
          <span className="text-[11px] font-semibold bg-white/15 px-2.5 py-1 rounded-full">
            Room Service + Table Dine-in
          </span>
        </div>

        <div className="p-5 flex flex-col sm:flex-row gap-6 items-center">
          <div className="shrink-0 bg-white p-3 rounded-xl border border-border shadow-sm">
            <QRCodeCanvas
              value={commonQrUrl}
              size={168}
              level="H"
              marginSize={4}
              fgColor="#0f172a"
            />
          </div>

          <div className="flex-1 min-w-0 space-y-4 w-full">
            <div>
              <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide mb-1.5">
                Guest Ordering Link
              </p>
              <div className="flex items-center gap-2">
                <code className="flex-1 text-xs bg-muted px-3 py-2 rounded-lg truncate font-mono border border-border">
                  {commonQrUrl}
                </code>
                <Button size="sm" variant="outline" className="h-8 shrink-0" onClick={() => void handleCopyCommon()}>
                  {copiedCommon ? <Check className="w-3.5 h-3.5 text-green-600" /> : <Copy className="w-3.5 h-3.5" />}
                </Button>
              </div>
            </div>

            <div className="bg-sky-50 border border-sky-200 rounded-xl p-3 text-xs text-sky-900 space-y-1">
              <p className="font-semibold">How guests order:</p>
              <ol className="list-decimal list-inside space-y-0.5 text-sky-800">
                <li>Guest scans this single Common QR code (or a dining table QR)</li>
                <li>Chooses <strong>Room Service</strong> (with room &amp; complimentary services) or <strong>Table Dine-in</strong></li>
                <li>Orders link seamlessly to their active hotel stay or dining session</li>
              </ol>
            </div>

            <div className="flex gap-2 flex-wrap">
              <Button
                size="sm"
                className="bg-sky-600 hover:bg-sky-700 text-white h-9"
                onClick={() => void handleDownloadCommon()}
                disabled={downloadingCommon || printingCommon}
              >
                {downloadingCommon ? <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" /> : <Download className="w-3.5 h-3.5 mr-1.5" />}
                Download PNG
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="h-9"
                onClick={() => void handlePrintCommon()}
                disabled={printingCommon || downloadingCommon}
              >
                {printingCommon ? <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" /> : <Printer className="w-3.5 h-3.5 mr-1.5" />}
                Print / Save PDF
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="h-9"
                onClick={() => window.open(commonQrUrl, "_blank")}
              >
                <ExternalLink className="w-3.5 h-3.5 mr-1.5" /> Preview Menu
              </Button>
            </div>
          </div>
        </div>
      </div>

      {/* ── SECTION A: ROOM SERVICE (FLOORS & ROOMS) ───────────────────────── */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-sky-100 text-sky-700 flex items-center justify-center shrink-0">
              <BedDouble className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-lg font-bold">1. Room Service — Floors &amp; Rooms</h2>
              <p className="text-xs text-muted-foreground">
                Create floors and rooms, manage room availability, and view live guest stay occupancy.
              </p>
            </div>
          </div>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" onClick={openAddFloor}>
              <Plus className="w-4 h-4 mr-1" /> Add Floor
            </Button>
            <Button
              size="sm"
              className="bg-sky-600 hover:bg-sky-700 text-white"
              disabled={!overview || overview.floors.length === 0}
              onClick={() => openAddRoom()}
            >
              <Plus className="w-4 h-4 mr-1" /> Add Room
            </Button>
          </div>
        </div>

        {loadingOverview ? (
          <div className="bg-card border border-border rounded-xl p-10 flex justify-center">
            <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
          </div>
        ) : !overview || overview.floors.length === 0 ? (
          <div className="bg-card border-2 border-dashed border-border rounded-xl py-10 text-center text-muted-foreground">
            <Building2 className="w-8 h-8 mx-auto mb-2 opacity-30" />
            <p className="text-sm font-medium text-foreground">No floors configured yet</p>
            <p className="text-xs mt-1">Add your first floor (e.g. 1st Floor, Executive Wing) to start adding rooms.</p>
          </div>
        ) : (
          <div className="space-y-4">
            {overview.floors.map((floor) => {
              const floorRooms = overview.rooms.filter((r) => r.floorId === floor.id);
              return (
                <div key={floor.id} className="bg-card border border-border rounded-xl p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2.5">
                    <div className="flex items-center gap-2">
                      <Building2 className="w-4 h-4 text-sky-600" />
                      <h3 className="font-semibold text-sm">{floor.name}</h3>
                      <span className="text-xs text-muted-foreground">(Order #{floor.floorNumber})</span>
                      {!floor.isActive && (
                        <span className="text-[10px] px-2 py-0.5 rounded bg-muted text-muted-foreground font-semibold">
                          Disabled
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1">
                      <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => openAddRoom(floor.id)}>
                        <Plus className="w-3.5 h-3.5 mr-1" /> Room
                      </Button>
                      <Button size="sm" variant="ghost" className="h-7 w-7 p-0" onClick={() => openEditFloor(floor)} title="Edit floor">
                        <Pencil className="w-3.5 h-3.5" />
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 text-xs px-2"
                        onClick={() => void handleToggleFloorActive(floor)}
                      >
                        {floor.isActive ? "Disable" : "Enable"}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 w-7 p-0 text-destructive hover:text-destructive"
                        onClick={() => void handleDeleteFloor(floor)}
                        title="Delete floor"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </Button>
                    </div>
                  </div>

                  {floorRooms.length === 0 ? (
                    <p className="text-xs text-muted-foreground italic py-1">No rooms added on this floor yet.</p>
                  ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                      {floorRooms.map((room) => (
                        <div
                          key={room.id}
                          className={cn(
                            "rounded-xl border p-3 flex flex-col justify-between gap-2.5",
                            !room.isActive
                              ? "border-border bg-muted/40 opacity-75"
                              : room.isOccupied
                                ? "border-sky-300 bg-sky-50/40"
                                : "border-border bg-background",
                          )}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <p className="font-semibold text-sm truncate">Room {room.roomNumber}</p>
                              {room.roomType && (
                                <p className="text-[11px] text-muted-foreground truncate">{room.roomType}</p>
                              )}
                            </div>
                            <span
                              className={cn(
                                "text-[10px] font-semibold px-2 py-0.5 rounded-full shrink-0",
                                !room.isActive
                                  ? "bg-muted text-muted-foreground"
                                  : room.isOccupied
                                    ? "bg-sky-100 text-sky-800"
                                    : "bg-emerald-100 text-emerald-700",
                              )}
                            >
                              {!room.isActive ? "Disabled" : room.isOccupied ? "Occupied" : "Vacant"}
                            </span>
                          </div>

                          {room.activeStay && (
                            <div className="text-[11px] text-sky-900 bg-white/80 border border-sky-200/80 rounded-lg px-2.5 py-1.5">
                              <p className="font-medium truncate">
                                Guest: {room.activeStay.guestName || "Guest"} (+{room.activeStay.customerPhone})
                              </p>
                              <p className="text-muted-foreground">
                                {room.activeStay.roomPhoneLock ? "Phone Locked" : "Phone Open"}
                              </p>
                            </div>
                          )}

                          <div className="flex items-center justify-between gap-1 pt-0.5">
                            <Link href="/restaurant/hotel" className="text-[11px] font-medium text-sky-700 hover:underline">
                              {room.isOccupied ? "Manage Stay" : "Check-In"}
                            </Link>
                            <div className="flex items-center gap-1">
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-7 w-7 p-0"
                                onClick={() => openEditRoom(room)}
                                title="Edit room"
                              >
                                <Pencil className="w-3.5 h-3.5" />
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-7 px-2 text-[11px]"
                                onClick={() => void handleToggleRoomActive(room)}
                              >
                                {room.isActive ? "Disable" : "Enable"}
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-7 w-7 p-0 text-destructive hover:text-destructive"
                                onClick={() => void handleDeleteRoom(room)}
                                title="Delete room"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </Button>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* ── SECTION B: TABLE DINE-IN (DINING AREAS, TABLES & TABLE QRS) ──── */}
      <section className="space-y-4">
        <div className="flex items-center gap-2.5">
          <div className="w-9 h-9 rounded-xl bg-orange-100 text-orange-600 flex items-center justify-center shrink-0">
            <UtensilsCrossed className="w-4 h-4" />
          </div>
          <div>
            <h2 className="text-lg font-bold">2. Table Dine-in — Dining Areas &amp; Tables</h2>
            <p className="text-xs text-muted-foreground">
              Create dining areas, add or edit tables, toggle availability, and download/print table QR codes.
            </p>
          </div>
        </div>

        <form onSubmit={handleAddTable} className="bg-card border border-border rounded-xl p-4 space-y-4">
          <div className="space-y-2">
            <Label className="text-sm font-medium">
              Step 1 — Select or create a Dining Area
              <span className="text-muted-foreground font-normal ml-1">(optional)</span>
            </Label>
            <div className="flex flex-wrap gap-2">
              {existingAreas.map((area) => (
                <button
                  key={area}
                  type="button"
                  onClick={() => {
                    setFormArea(area);
                    setShowNewAreaInput(false);
                    setNewAreaInput("");
                  }}
                  className={cn(
                    "px-3 py-1.5 rounded-lg border text-sm font-medium transition-all",
                    formArea === area && !showNewAreaInput
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-background hover:border-primary/50",
                  )}
                >
                  {area}
                </button>
              ))}

              <button
                type="button"
                onClick={() => {
                  setShowNewAreaInput(true);
                  setFormArea("");
                }}
                className={cn(
                  "px-3 py-1.5 rounded-lg border text-sm font-medium transition-all flex items-center gap-1",
                  showNewAreaInput
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-dashed border-border hover:border-primary/50 text-muted-foreground",
                )}
              >
                <Plus className="w-3.5 h-3.5" /> New Dining Area
              </button>

              {(formArea || showNewAreaInput) && (
                <button
                  type="button"
                  onClick={() => {
                    setFormArea("");
                    setShowNewAreaInput(false);
                    setNewAreaInput("");
                  }}
                  className="px-3 py-1.5 rounded-lg border border-border text-sm text-muted-foreground hover:border-primary/50 transition-all"
                >
                  No Area
                </button>
              )}
            </div>

            {showNewAreaInput && (
              <Input
                placeholder="Dining Area name, e.g. Main Dining Hall, Rooftop Café, Garden"
                value={newAreaInput}
                onChange={(e) => setNewAreaInput(e.target.value)}
                className="h-10 max-w-sm"
                autoFocus
              />
            )}
          </div>

          <div className="space-y-2">
            <Label className="text-sm font-medium">Step 2 — Add Table Number</Label>
            <div className="flex flex-wrap gap-3 items-center">
              <Input
                placeholder="e.g. T1, Table 4, A-1"
                value={newTableNumber}
                onChange={(e) => setNewTableNumber(e.target.value)}
                className="h-10 max-w-xs"
              />
              <Button
                type="submit"
                className="bg-orange-500 hover:bg-orange-600 text-white h-10 shrink-0"
                disabled={addingTable || !newTableNumber.trim()}
              >
                {addingTable ? <Loader2 className="w-4 h-4 animate-spin mr-1.5" /> : <Plus className="w-4 h-4 mr-1.5" />}
                Add Table
              </Button>
            </div>
            {(formArea || (showNewAreaInput && newAreaInput.trim())) && (
              <p className="text-xs text-muted-foreground">
                Adding to dining area: <strong>{showNewAreaInput ? newAreaInput : formArea}</strong>
              </p>
            )}
          </div>
        </form>

        {tables.length === 0 ? (
          <div className="bg-card border-2 border-dashed border-border rounded-xl py-10 text-center text-muted-foreground">
            <UtensilsCrossed className="w-8 h-8 mx-auto mb-2 opacity-30" />
            <p className="text-sm font-medium text-foreground">No dining tables configured yet</p>
            <p className="text-xs mt-1">
              Add dining areas and tables above to accept Table Dine-in orders and generate per-table QR codes.
            </p>
          </div>
        ) : (
          <div className="space-y-5">
            {sortedAreaKeys.map((key) => {
              const isNamedArea = key !== "__none__";
              const groupTables = areaGroups[key];
              return (
                <div key={key} className="space-y-2.5">
                  <div className="flex items-center gap-2">
                    <span className="w-4 h-px bg-border inline-block" />
                    <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                      {isNamedArea ? key : "Main / No Area"}
                    </span>
                    {isNamedArea && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                        onClick={() => {
                          setRenamingAreaFrom(key);
                          setRenamingAreaTo(key);
                        }}
                      >
                        <Pencil className="w-3 h-3 mr-1" /> Rename Area
                      </Button>
                    )}
                    <span className="flex-1 h-px bg-border inline-block" />
                    <span className="text-xs text-muted-foreground">
                      {groupTables.length} table{groupTables.length !== 1 ? "s" : ""}
                    </span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                    {groupTables.map((table) => {
                      const active = table.isActive !== false;
                      return (
                        <div
                          key={table.id}
                          className={cn(
                            "bg-card border rounded-xl p-3.5 flex items-center justify-between gap-2",
                            !active
                              ? "border-border bg-muted/40 opacity-75"
                              : table.isOccupied
                                ? "border-orange-300 bg-orange-50/30"
                                : "border-border",
                          )}
                        >
                          <div className="min-w-0">
                            <p className="font-semibold text-sm truncate">Table {table.tableNumber}</p>
                            <div className="flex items-center gap-1.5 mt-0.5">
                              <span
                                className={cn(
                                  "text-xs font-medium",
                                  !active
                                    ? "text-muted-foreground"
                                    : table.isOccupied
                                      ? "text-orange-600"
                                      : "text-emerald-600",
                                )}
                              >
                                {!active ? "Disabled" : table.isOccupied ? "Occupied" : "Available"}
                              </span>
                            </div>
                          </div>

                          <div className="flex items-center gap-1 shrink-0">
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 px-2 text-xs"
                              onClick={() => {
                                setQrTable(table);
                                setCopiedTableQr(false);
                              }}
                              title="Table QR"
                            >
                              <QrCode className="w-3.5 h-3.5 mr-1" /> QR
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-7 w-7 p-0"
                              onClick={() => openEditTable(table)}
                              title="Edit table"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-7 w-7 p-0"
                              onClick={() => void handleToggleTableActive(table)}
                              title={active ? "Disable table" : "Enable table"}
                            >
                              <Power className={cn("w-3.5 h-3.5", active ? "text-emerald-600" : "text-muted-foreground")} />
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-7 w-7 p-0 text-destructive hover:text-destructive"
                              onClick={() => void handleDeleteTable(table)}
                              title="Delete table"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* ── Floor Modal ──────────────────────────────────────────────────── */}
      <Dialog open={floorDialogOpen} onOpenChange={setFloorDialogOpen}>
        <DialogContent className="sm:max-w-[400px]">
          <DialogHeader>
            <DialogTitle>{editingFloor ? "Edit Floor" : "Add Floor"}</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleSaveFloor} className="space-y-4">
            <div className="space-y-1.5">
              <Label>Floor Name</Label>
              <Input
                placeholder="e.g. First Floor, Executive Wing"
                value={floorName}
                onChange={(e) => setFloorName(e.target.value)}
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label>Display Order</Label>
              <Input
                type="number"
                value={floorNumber}
                onChange={(e) => setFloorNumber(e.target.value)}
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setFloorDialogOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={savingFloor} className="bg-sky-600 hover:bg-sky-700 text-white">
                {savingFloor && <Loader2 className="w-4 h-4 animate-spin mr-1.5" />}
                Save Floor
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* ── Room Modal ───────────────────────────────────────────────────── */}
      <Dialog open={roomDialogOpen} onOpenChange={setRoomDialogOpen}>
        <DialogContent className="sm:max-w-[420px]">
          <DialogHeader>
            <DialogTitle>{editingRoom ? "Edit Room" : "Add Room"}</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleSaveRoom} className="space-y-4">
            <div className="space-y-1.5">
              <Label>Floor</Label>
              <select
                value={roomFloorId}
                onChange={(e) => setRoomFloorId(e.target.value)}
                required
                className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
              >
                {overview?.floors.map((f) => (
                  <option key={f.id} value={String(f.id)}>
                    {f.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1.5">
              <Label>Room Number</Label>
              <Input
                placeholder="e.g. 101, 204, Suite-1"
                value={roomNumber}
                onChange={(e) => setRoomNumber(e.target.value)}
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label>Room Type (Optional)</Label>
              <Input
                placeholder="e.g. Deluxe, Suite, Standard"
                value={roomType}
                onChange={(e) => setRoomType(e.target.value)}
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setRoomDialogOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={savingRoom} className="bg-sky-600 hover:bg-sky-700 text-white">
                {savingRoom && <Loader2 className="w-4 h-4 animate-spin mr-1.5" />}
                Save Room
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* ── Edit Table Modal ─────────────────────────────────────────────── */}
      <Dialog open={Boolean(editingTable)} onOpenChange={(o) => { if (!o) setEditingTable(null); }}>
        <DialogContent className="sm:max-w-[400px]">
          <DialogHeader>
            <DialogTitle>Edit Table</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleSaveTable} className="space-y-4">
            <div className="space-y-1.5">
              <Label>Table Number</Label>
              <Input
                value={editTableNumber}
                onChange={(e) => setEditTableNumber(e.target.value)}
                placeholder="e.g. T1"
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label>Dining Area (Optional)</Label>
              <Input
                value={editTableArea}
                onChange={(e) => setEditTableArea(e.target.value)}
                placeholder="e.g. Rooftop, Main Hall (leave blank for none)"
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setEditingTable(null)}>
                Cancel
              </Button>
              <Button type="submit" disabled={savingTable} className="bg-orange-500 hover:bg-orange-600 text-white">
                {savingTable && <Loader2 className="w-4 h-4 animate-spin mr-1.5" />}
                Save Table
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* ── Rename Dining Area Modal ─────────────────────────────────────── */}
      <Dialog open={Boolean(renamingAreaFrom)} onOpenChange={(o) => { if (!o) setRenamingAreaFrom(null); }}>
        <DialogContent className="sm:max-w-[400px]">
          <DialogHeader>
            <DialogTitle>Rename Dining Area</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleRenameArea} className="space-y-4">
            <div className="space-y-1.5">
              <Label>Current Area</Label>
              <Input value={renamingAreaFrom ?? ""} disabled />
            </div>
            <div className="space-y-1.5">
              <Label>New Area Name</Label>
              <Input
                value={renamingAreaTo}
                onChange={(e) => setRenamingAreaTo(e.target.value)}
                placeholder="e.g. Garden Lounge"
                required
                autoFocus
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setRenamingAreaFrom(null)}>
                Cancel
              </Button>
              <Button type="submit" disabled={savingAreaRename} className="bg-orange-500 hover:bg-orange-600 text-white">
                {savingAreaRename && <Loader2 className="w-4 h-4 animate-spin mr-1.5" />}
                Rename Area
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* ── Table QR Modal ───────────────────────────────────────────────── */}
      <Dialog open={Boolean(qrTable)} onOpenChange={(o) => { if (!o) setQrTable(null); }}>
        <DialogContent className="sm:max-w-[430px]">
          <DialogHeader>
            <DialogTitle>
              Table QR — {qrTable?.area ? `${qrTable.area} · ` : ""}Table {qrTable?.tableNumber}
            </DialogTitle>
          </DialogHeader>
          {qrTable && (
            <div className="space-y-4">
              <div className="flex justify-center bg-muted/30 p-4 rounded-xl border border-border">
                <div className="bg-white p-3 rounded-xl border border-border">
                  <QRCodeCanvas
                    value={getTableMenuUrl(qrTable.id)}
                    size={180}
                    level="H"
                    marginSize={4}
                    fgColor="#1a1a1a"
                  />
                </div>
              </div>

              <div className="space-y-1">
                <Label className="text-xs text-muted-foreground">Direct Table Ordering URL</Label>
                <div className="flex items-center gap-2">
                  <code className="flex-1 text-xs bg-muted px-3 py-2 rounded-lg truncate font-mono border border-border">
                    {getTableMenuUrl(qrTable.id)}
                  </code>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={async () => {
                      await navigator.clipboard.writeText(getTableMenuUrl(qrTable.id));
                      setCopiedTableQr(true);
                      setTimeout(() => setCopiedTableQr(false), 2000);
                    }}
                  >
                    {copiedTableQr ? <Check className="w-3.5 h-3.5 text-green-600" /> : <Copy className="w-3.5 h-3.5" />}
                  </Button>
                </div>
              </div>

              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  className="bg-orange-500 hover:bg-orange-600 text-white"
                  disabled={downloadingTableQr}
                  onClick={async () => {
                    setDownloadingTableQr(true);
                    try {
                      const dataUrl = await buildQRLabelPNG({
                        url: getTableMenuUrl(qrTable.id),
                        restaurantName: restaurant.name,
                      });
                      const link = document.createElement("a");
                      link.download = `table-${qrTable.tableNumber}-qr.png`;
                      link.href = dataUrl;
                      link.click();
                    } finally {
                      setDownloadingTableQr(false);
                    }
                  }}
                >
                  {downloadingTableQr ? <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" /> : <Download className="w-3.5 h-3.5 mr-1.5" />}
                  Download PNG
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={printingTableQr}
                  onClick={async () => {
                    setPrintingTableQr(true);
                    try {
                      const opened = await printQRLabel({
                        url: getTableMenuUrl(qrTable.id),
                        restaurantName: restaurant.name,
                      });
                      if (!opened) toast.error("Pop-up blocked. Allow pop-ups to print.");
                    } finally {
                      setPrintingTableQr(false);
                    }
                  }}
                >
                  {printingTableQr ? <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" /> : <Printer className="w-3.5 h-3.5 mr-1.5" />}
                  Print
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={regeneratingQrId === qrTable.id}
                  onClick={() => void handleRegenerateTableQr(qrTable)}
                >
                  <RefreshCw className={cn("w-3.5 h-3.5 mr-1.5", regeneratingQrId === qrTable.id && "animate-spin")} />
                  Regenerate
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
