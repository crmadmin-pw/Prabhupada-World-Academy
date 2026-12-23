import { getTodayIST } from '@/lib/streakUtils';
import { useEffect, useState, useCallback } from 'react';
import { useUnsavedWork } from '@/lib/formActivity';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/checkbox';
import { Skeleton } from '@/components/ui/skeleton';
import { Badge } from '@/components/ui/badge';
import { CheckSquare, Users, CheckCircle2 } from 'lucide-react';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import GroupSelect from '@/components/bvsl/GroupSelect';
import { toast } from 'sonner';
import { useReactiveLoader } from '@/hooks/useReactiveLoader';
import { format } from 'date-fns';
import { getAttendanceForDate, conductBvSession, cancelBvSession } from '@/lib/endpoints-sdk';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from '@/components/ui/alert-dialog';
import type { GetAttendanceForDateOutputType, GetBvslGroupsOutputType } from '@/lib/endpoints-sdk';

type Group = GetBvslGroupsOutputType['groups'][0];
type AttendanceMember = GetAttendanceForDateOutputType['members'][0];
type AttendanceDraft = {
  duration: string;
  present: string[];
  leave: string[];
  minutes: Record<string, string>;
};

const MIN_MEETING_MINUTES = 15;
const MAX_MEETING_MINUTES = 300;

/** Clamp a finished duration into 15–300. An empty draft keeps the previous value. */
function commitMeetingMinutes(raw: string, fallback: number): number {
  const parsed = parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(MAX_MEETING_MINUTES, Math.max(MIN_MEETING_MINUTES, parsed));
}

interface Props {
  bvslId: string;
  groups: Group[];
}

export default function BvslAttendancePanel({ bvslId, groups }: Props) {
  const [groupSelection, setGroupSelection] = useState(() => groups[0]?.id || '');
  // Groups can arrive after mount or change when assignments refresh. Use the
  // same fallback the selector displays, rather than leaving an empty/stale id.
  const selectedGroupId = groups.some(group => group.id === groupSelection)
    ? groupSelection : groups[0]?.id || '';
  const [sessionDate, setSessionDate] = useState(format(new Date(), 'yyyy-MM-dd'));
  const [totalMeetingMinutes, setTotalMeetingMinutes] = useState(60);
  // String while typing so clearing "60" or replacing the first digit is not snapped back to 60.
  const [durationDraft, setDurationDraft] = useState('60');
  const [members, setMembers] = useState<AttendanceMember[]>([]);
  const [presentIds, setPresentIds] = useState<Set<string>>(new Set());
  const [leaveIds, setLeaveIds] = useState<Set<string>>(new Set());
  const [attendedMinutesMap, setAttendedMinutesMap] = useState<Record<string, number>>({});
  const [localMinutesMap, setLocalMinutesMap] = useState<Record<string, string>>({});
  const [sessionExists, setSessionExists] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const draftKey = bvslId && selectedGroupId && sessionDate
    ? 'attendance-draft:v1:' + JSON.stringify([bvslId, selectedGroupId, sessionDate])
    : '';
  const [loadedKey, setLoadedKey] = useState('');
  const [recoverableDraft, setRecoverableDraft] = useState<AttendanceDraft | null>(null);
  const [draftStored, setDraftStored] = useState(false);
  useUnsavedWork(hasUnsavedChanges || saving);

  useEffect(() => {
    if (!hasUnsavedChanges || loading || loadedKey !== draftKey || !draftKey) return;
    const draft: AttendanceDraft = {
      duration: durationDraft,
      present: [...presentIds],
      leave: [...leaveIds],
      minutes: Object.fromEntries([...presentIds].map(id => [
        id, localMinutesMap[id] ?? String(attendedMinutesMap[id] ?? totalMeetingMinutes),
      ])),
    };
    try {
      localStorage.setItem(draftKey, JSON.stringify(draft));
      setDraftStored(true);
    } catch { setDraftStored(false); }
  }, [draftKey, loadedKey, hasUnsavedChanges, loading, durationDraft, presentIds, leaveIds,
    localMinutesMap, attendedMinutesMap, totalMeetingMinutes]);

  const loadAttendance = useReactiveLoader(async (read, groupId: string, date: string, silent = false) => {
    if (!groupId || !date) return;
    if (!read.background) {
      setLoadError(null);
      if (!silent) setLoading(true);
    }
    try {
      const res = await read(() => getAttendanceForDate({ groupId, date }));
      if (!read.background) {
        const key = bvslId ? 'attendance-draft:v1:' + JSON.stringify([bvslId, groupId, date]) : '';
        setLoadedKey(key);
        try {
          setRecoverableDraft(key ? JSON.parse(localStorage.getItem(key) || 'null') : null);
        } catch { setRecoverableDraft(null); }
      }
      setLoadError(null);
      setMembers(res.members);
      setLeaveIds(new Set(res.members.filter((m: any) => m.status === 'L').map((m: AttendanceMember) => m.userDbId)));
      setSessionExists(res.sessionExists);
      const loadedMinutes = res.totalMeetingMinutes || 60;
      setTotalMeetingMinutes(loadedMinutes);
      setDurationDraft(String(loadedMinutes));

      const minutesMap: Record<string, number> = {};
      res.members.forEach((m: any) => {
        if (m.userDbId) {
          minutesMap[m.userDbId] = typeof m.attendedMinutes === 'number' ? m.attendedMinutes : (m.present ? (res.totalMeetingMinutes || 60) : 0);
        }
      });
      setAttendedMinutesMap(minutesMap);
      // Sync local display map too
      setLocalMinutesMap(Object.fromEntries(Object.entries(minutesMap).map(([k, v]) => [k, String(v)])));

      // An unsaved session starts with no marks.
      if (res.sessionExists) {
        const presentSet = new Set<string>(
          res.members.filter((m: AttendanceMember) => m.present === true).map((m: AttendanceMember) => m.userDbId as string)
        );
        setPresentIds(presentSet);
      } else {
        setPresentIds(new Set());
      }
    } catch {
      if (!read.cancelled && !read.background) {
        setLoadError('Could not load attendance members. Please try again.');
        toast.error('Failed to load members');
      }
    }
    finally { if (!read.cancelled && !silent) setLoading(false); }
  }, [], !hasUnsavedChanges && !saving);

  useEffect(() => {
    setHasUnsavedChanges(false);
    setSaveError(null);
    setDraftStored(false);
    setRecoverableDraft(null);
    setLoadedKey('');
    setMembers([]);
    setPresentIds(new Set());
    setLeaveIds(new Set());
    setAttendedMinutesMap({});
    setLocalMinutesMap({});
    setSessionExists(false);
    setLoadError(null);
    if (selectedGroupId && sessionDate) loadAttendance(selectedGroupId, sessionDate);
  }, [selectedGroupId, sessionDate, draftKey, loadAttendance]);

  const togglePresent = (userDbId: string) => {
    setHasUnsavedChanges(true);
    setLeaveIds(prev => { const next = new Set(prev); next.delete(userDbId); return next; });
    setPresentIds(prev => {
      const next = new Set(prev);
      if (next.has(userDbId)) {
        next.delete(userDbId);
        setAttendedMinutesMap(m => ({ ...m, [userDbId]: 0 }));
        setLocalMinutesMap(m => ({ ...m, [userDbId]: '0' }));
      } else {
        next.add(userDbId);
        setAttendedMinutesMap(m => ({ ...m, [userDbId]: totalMeetingMinutes }));
        setLocalMinutesMap(m => ({ ...m, [userDbId]: String(totalMeetingMinutes) }));
      }
      return next;
    });
  };

  const toggleLeave = (userDbId: string) => {
    setHasUnsavedChanges(true);
    setLeaveIds(prev => {
      const next = new Set(prev);
      if (next.has(userDbId)) next.delete(userDbId);
      else next.add(userDbId);
      return next;
    });
    setPresentIds(prev => { const next = new Set(prev); next.delete(userDbId); return next; });
    setAttendedMinutesMap(prev => ({ ...prev, [userDbId]: 0 }));
    setLocalMinutesMap(prev => ({ ...prev, [userDbId]: '0' }));
  };

  const handleAttendedMinutesChange = (userDbId: string, val: number) => {
    setHasUnsavedChanges(true);
    const clamped = Math.max(0, Math.min(totalMeetingMinutes, val));
    if (clamped > 0) setLeaveIds(prev => { const next = new Set(prev); next.delete(userDbId); return next; });
    setAttendedMinutesMap(prev => ({ ...prev, [userDbId]: clamped }));
    if (clamped > 0 && !presentIds.has(userDbId)) {
      setPresentIds(prev => new Set(prev).add(userDbId));
    } else if (clamped === 0 && presentIds.has(userDbId)) {
      setPresentIds(prev => {
        const next = new Set(prev);
        next.delete(userDbId);
        return next;
      });
    }
  };

  const commitMinutes = (userDbId: string, raw: string) => {
    const parsed = parseInt(raw, 10);
    const val = isNaN(parsed) ? 0 : parsed;
    const clamped = Math.max(0, Math.min(totalMeetingMinutes, val));
    setLocalMinutesMap(m => ({ ...m, [userDbId]: String(clamped) }));
    handleAttendedMinutesChange(userDbId, clamped);
  };

  const applyMeetingMinutes = (next: number) => {
    setTotalMeetingMinutes(next);
    setAttendedMinutesMap(map => {
      let changed = false;
      const updated = { ...map };
      for (const id of Object.keys(updated)) {
        if (updated[id] > next) {
          updated[id] = next;
          changed = true;
        }
      }
      return changed ? updated : map;
    });
    setLocalMinutesMap(map => {
      let changed = false;
      const updated = { ...map };
      for (const id of Object.keys(updated)) {
        const n = parseInt(updated[id], 10);
        if (Number.isFinite(n) && n > next) {
          updated[id] = String(next);
          changed = true;
        }
      }
      return changed ? updated : map;
    });
  };

  const commitDurationDraft = (raw: string) => {
    const next = commitMeetingMinutes(raw, totalMeetingMinutes);
    setDurationDraft(String(next));
    applyMeetingMinutes(next);
    return next;
  };

  const handleSave = async () => {
    if (!selectedGroupId) { toast.error('Select a group'); return; }
    const minutes = commitDurationDraft(durationDraft);
    setSaveError(null);
    setSaving(true);
    try {
      const memberAttendance = members.map(({ userDbId }) => {
        const raw = localMinutesMap[userDbId];
        const attendedMinutes = presentIds.has(userDbId)
          ? Math.max(0, Math.min(minutes, raw === undefined ? attendedMinutesMap[userDbId] ?? minutes : Number.parseInt(raw, 10) || 0))
          : 0;
        const present = attendedMinutes > 0;
        return {
          userDbId,
          present,
          status: leaveIds.has(userDbId) ? 'L' as const : present ? 'P' as const : 'A' as const,
          attendedMinutes,
        };
      });

      const res = await conductBvSession({
        bvslId,
        groupId: selectedGroupId,
        sessionDate,
        totalMeetingMinutes: minutes,
        memberAttendance,
        presentUserIds: memberAttendance.filter(member => member.present).map(member => member.userDbId),
      });
      if (!res.success) throw new Error(res.message || 'Failed to save attendance');
      try { if (draftKey) localStorage.removeItem(draftKey); } catch { /* Storage can be unavailable. */ }
      setRecoverableDraft(null);
      setDraftStored(false);
      toast.success(`Attendance saved for ${groups.find(group => group.id === selectedGroupId)?.groupName || 'this group'} on ${format(new Date(sessionDate + 'T12:00:00'), 'MMM d, yyyy')}.`);
      setSessionExists(true);
      setHasUnsavedChanges(false);
      await loadAttendance(selectedGroupId, sessionDate, true);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'Failed to save attendance');
    } finally { setSaving(false); }
  };

  const handleCancelSession = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      await cancelBvSession({ groupId: selectedGroupId, sessionDate });
      try { if (draftKey) localStorage.removeItem(draftKey); } catch { /* Storage may be unavailable. */ }
      setHasUnsavedChanges(false);
      setRecoverableDraft(null);
      setDraftStored(false);
      await loadAttendance(selectedGroupId, sessionDate, true);
      toast.success('Session removed. This date will no longer count in attendance.');
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'Could not remove session');
    } finally { setSaving(false); }
  };

  if (groups.length === 0) return (
    <div className="text-center py-12 text-muted-foreground">
      <Users className="w-10 h-10 mx-auto mb-3 opacity-30" />
      <p className="font-medium">No groups found</p>
      <p className="text-sm mt-1">Create a BV group first to mark attendance.</p>
    </div>
  );

  const presentCount = presentIds.size;
  const totalCount = members.length;

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <CheckSquare className="w-5 h-5 text-primary" />
        <h3 className="text-lg font-semibold">Mark Attendance</h3>
      </div>

      {/* Group selector */}
      <div className="flex items-center justify-between gap-3 flex-wrap bg-card p-3 rounded-xl border border-border/80 shadow-xs">
        <div className="flex items-center gap-2">
          <Users className="w-4 h-4 text-primary" />
          <span className="text-xs font-semibold text-foreground uppercase tracking-wider">Select Reading Group:</span>
        </div>
        <GroupSelect
          groups={groups}
          selectedGroupId={selectedGroupId}
          onSelectGroup={id => { if (!saving) setGroupSelection(id); }}
        />
      </div>

      <Card className="overflow-visible md:overflow-hidden">
        <CardContent className="pt-4 space-y-4">
          <fieldset disabled={saving} className="min-w-0 space-y-4">
          {/* Date & Meeting Duration picker */}
          <div className="flex items-center justify-between gap-4 flex-wrap border-b border-border pb-3">
            <div className="flex items-center gap-2 flex-1 min-w-[200px]">
              <label className="text-xs font-semibold text-muted-foreground whitespace-nowrap">Session Date</label>
              <Input
                type="date"
                aria-label="Session date"
                max={groups.find(group => group.id === selectedGroupId)?.segment === 'PW' ? getTodayIST() : undefined}
                value={sessionDate}
                onChange={e => setSessionDate(e.target.value)}
                className="h-9 max-w-[170px]"
              />
            </div>
            <div className="flex items-center gap-2">
              <label className="text-xs font-semibold text-muted-foreground whitespace-nowrap">Total Meeting Duration</label>
              <Input
                type="text"
                inputMode="numeric"
                autoComplete="off"
                aria-label="Total meeting duration in minutes"
                value={durationDraft}
                onChange={e => {
                  const raw = e.target.value.replace(/\D/g, '').slice(0, 3);
                  setHasUnsavedChanges(true);
                  setDurationDraft(raw);
                  if (raw === '') return;
                  const parsed = parseInt(raw, 10);
                  if (parsed >= MIN_MEETING_MINUTES && parsed <= MAX_MEETING_MINUTES) {
                    applyMeetingMinutes(parsed);
                  }
                }}
                onBlur={() => { commitDurationDraft(durationDraft); }}
                onKeyDown={e => { if (e.key === 'Enter') (e.currentTarget as HTMLInputElement).blur(); }}
                className="h-9 w-20 text-center font-bold"
              />
              <span className="text-xs text-muted-foreground font-medium">mins</span>
            </div>
            {sessionExists && !loading && !loadError && (
              <Badge className="bg-green-100 text-green-700 border-green-300 gap-1 text-xs">
                <CheckCircle2 className="w-3 h-3" /> Previously saved
              </Badge>
            )}
          </div>

          {!loading && !loadError && members.length > 0 && (
            <div role="status" className="text-sm text-muted-foreground">
              {hasUnsavedChanges
                ? draftStored ? 'Draft saved on this device. Select Save Attendance or Update Attendance to submit it.' : 'Unsaved changes. Submit attendance before leaving.'
                : !sessionExists ? 'No attendance has been saved for this group and session date.' : null}
              {recoverableDraft && !hasUnsavedChanges && (
                <div className="flex flex-wrap items-center gap-2">
                  <span>An unfinished draft is available for this date.</span>
                  <Button type="button" size="sm" variant="outline" onClick={() => {
                    const draft = recoverableDraft;
                    const ids = new Set(members.map(member => member.userDbId));
                    const duration = commitMeetingMinutes(draft.duration, totalMeetingMinutes);
                    const present = new Set(draft.present.filter(id => ids.has(id)));
                    const minutes = Object.fromEntries([...present].map(id => [
                      id, Math.min(duration, Math.max(0, Number.parseInt(draft.minutes[id], 10) || 0)),
                    ]));
                    setDurationDraft(String(duration));
                    setTotalMeetingMinutes(duration);
                    setPresentIds(present);
                    setLeaveIds(new Set(draft.leave.filter(id => ids.has(id))));
                    setAttendedMinutesMap(minutes);
                    setLocalMinutesMap(Object.fromEntries(Object.entries(minutes).map(([id, value]) => [id, String(value)])));
                    setRecoverableDraft(null);
                    setHasUnsavedChanges(true);
                  }}>Restore draft</Button>
                  <Button type="button" size="sm" variant="ghost" onClick={() => {
                    try { localStorage.removeItem(draftKey); } catch { /* Storage can be unavailable. */ }
                    setRecoverableDraft(null);
                  }}>Discard draft</Button>
                </div>
              )}
            </div>
          )}

          {/* Member list */}
          {loading ? (
            <div className="space-y-2">
              {[...Array(4)].map((_, i) => <Skeleton key={i} className="h-12" />)}
            </div>
          ) : loadError ? (
            <div role="alert" className="rounded-lg border border-destructive/30 p-3 text-sm">
              <p>{loadError}</p>
              <Button type="button" size="sm" variant="outline" className="mt-2"
                onClick={() => loadAttendance(selectedGroupId, sessionDate)}>
                Retry loading members
              </Button>
            </div>
          ) : members.length > 0 ? (
            <div>
              <div className="flex items-center justify-between mb-2 flex-wrap gap-2">
                <label className="text-sm font-medium flex items-center gap-1">
                  <Users className="w-4 h-4" />
                  {presentCount}/{totalCount} present (Meeting: {totalMeetingMinutes} mins)
                </label>
                <div className="flex gap-2">
                  <Button size="sm" variant="outline" className="h-7 text-xs"
                    onClick={() => {
                      setPresentIds(new Set(members.map(m => m.userDbId)));
                      setLeaveIds(new Set());
                      setHasUnsavedChanges(true);
                      const m: Record<string, number> = {};
                      members.forEach(mem => { m[mem.userDbId] = totalMeetingMinutes; });
                      setAttendedMinutesMap(m);
                      setLocalMinutesMap(Object.fromEntries(Object.entries(m).map(([id, value]) => [id, String(value)])));
                    }}>
                    All Present
                  </Button>
                  <Button size="sm" variant="outline" className="h-7 text-xs"
                    onClick={() => {
                      setPresentIds(new Set());
                      setLeaveIds(new Set());
                      setHasUnsavedChanges(true);
                      setAttendedMinutesMap({});
                      setLocalMinutesMap({});
                    }}>
                    All Absent
                  </Button>
                </div>
              </div>
              <div className="grid min-w-0 gap-2 md:max-h-80 md:overflow-y-auto md:pr-1">
                {members.map(m => {
                  const isPresent = presentIds.has(m.userDbId);
                  const isLeave = leaveIds.has(m.userDbId);
                  const attMinutes = attendedMinutesMap[m.userDbId] ?? (isPresent ? totalMeetingMinutes : 0);
                  return (
                    <div
                      key={m.userDbId}
                      className={`flex min-w-0 flex-col gap-1 rounded-lg border p-2.5 transition-colors md:flex-row md:items-center md:justify-between md:gap-3 ${
                        isPresent
                          ? 'border-green-400 bg-green-50 dark:bg-green-950/20'
                          : isLeave
                          ? 'border-amber-400 bg-amber-50 dark:bg-amber-950/20'
                          : 'border-border hover:border-muted-foreground'
                      }`}
                    >
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
                        <label className="flex min-h-11 min-w-0 cursor-pointer items-center gap-2 md:min-h-0">
                        <Checkbox
                          aria-label={`Present: ${m.fullName}`}
                          checked={isPresent}
                          onCheckedChange={() => togglePresent(m.userDbId)}
                          className="shrink-0"
                        />
                        <span className="break-words text-sm font-medium">{m.fullName}</span>
                        </label>
                        {m.roleLabel && (
                          <span className="shrink-0 rounded-full border border-primary/30 bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                            {m.roleLabel}
                          </span>
                        )}
                        {m.supervisor && (
                          <span className="shrink-0 rounded-full border border-amber-400/60 bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
                            Supervisor
                          </span>
                        )}
                      </div>

                      {/* Attended Time Input & Label */}
                      <div className="flex min-w-0 flex-wrap items-center gap-2 md:shrink-0">
                        <Button type="button" size="sm" variant={isLeave ? 'default' : 'outline'}
                          className="h-7 text-xs" aria-label={isLeave ? `Remove leave for ${m.fullName}` : `Mark ${m.fullName} on leave`}
                          onClick={() => toggleLeave(m.userDbId)}>Leave</Button>
                        {isPresent ? (
                          <div className="flex max-w-full flex-wrap items-center gap-1.5 rounded-md border border-green-300 bg-background px-2 py-0.5 shadow-xs dark:border-green-800">
                            <span className="text-[11px] text-muted-foreground font-medium">Attended:</span>
                            <input
                              type="number"
                              inputMode="numeric"
                              aria-label={`Minutes attended by ${m.fullName}`}
                              min={0}
                              max={totalMeetingMinutes}
                              value={localMinutesMap[m.userDbId] ?? String(attMinutes)}
                              onChange={e => {
                                // Allow free typing by keeping local string state
                                setHasUnsavedChanges(true);
                                setLocalMinutesMap(prev => ({ ...prev, [m.userDbId]: e.target.value }));
                              }}
                              onBlur={e => commitMinutes(m.userDbId, e.target.value)}
                              onKeyDown={e => { if (e.key === 'Enter') commitMinutes(m.userDbId, (e.target as HTMLInputElement).value); }}
                              className="w-12 h-6 text-center text-xs font-bold bg-transparent focus:outline-none focus:ring-1 focus:ring-primary rounded"
                            />
                            <span className="text-[11px] text-muted-foreground">/ {totalMeetingMinutes} mins</span>
                          </div>
                        ) : (
                          <span className="text-xs text-muted-foreground font-normal">{isLeave ? 'On leave' : sessionExists || hasUnsavedChanges ? 'Absent (0 mins)' : 'Unmarked'}</span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : selectedGroupId ? (
            <p className="text-sm text-muted-foreground text-center py-4">No members in this group yet.</p>
          ) : null}
          </fieldset>

          <div className="sticky bottom-0 z-10 -mx-4 border-t bg-card px-4 pt-2 pb-[max(.5rem,env(safe-area-inset-bottom))] md:static md:mx-0 md:border-0 md:p-0">
          {saveError && !loading && (
            <p role="alert" className="text-sm text-destructive">
              Attendance was not confirmed saved. {saveError} Please try again.
            </p>
          )}
          <Button
            onClick={handleSave}
            disabled={saving || !draftKey || loadedKey !== draftKey || members.length === 0 || loading || !!loadError || (!sessionExists && !hasUnsavedChanges)}
            className="w-full"
          >
            {saving ? 'Saving...' : sessionExists ? 'Update Attendance' : 'Save Attendance'}
          </Button>
          {sessionExists && !loading && !loadError && (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button type="button" variant="outline" className="mt-2 w-full" disabled={saving}>Undo session for this date</Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Remove this session?</AlertDialogTitle>
                  <AlertDialogDescription>
                    This removes the session and every attendance mark for {sessionDate} in this group. Use this when no meeting took place. The marks will be archived for recovery.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Keep session</AlertDialogCancel>
                  <AlertDialogAction onClick={handleCancelSession}>Remove session</AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          )}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
