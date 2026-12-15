import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId, ThreadId, type ThreadArtifact } from "@t3tools/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { Atom } from "effect/reactivity";
import * as Haptics from "expo-haptics";
import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { SheetPane } from "../../components/ui/SheetPane";
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import { environmentThreadDetails } from "../../state/threads";
import { FileMarkdownPreview } from "../files/FileMarkdownPreview";
import { fileRoutePathSegments } from "../files/filePath";

type ArtifactsRouteParams = {
  readonly environmentId: string;
  readonly threadId: string;
  readonly cwd?: string;
};

const ARTIFACT_KIND_BADGE = {
  artifact: msg({ context: "thread artifact badge" })`Artifact`,
  plan: msg({ context: "thread artifact badge" })`Plan`,
  html: msg({ context: "thread artifact badge" })`HTML`,
  image: msg({ context: "thread artifact badge" })`Image`,
  media: msg({ context: "thread artifact badge" })`Media`,
  document: msg({ context: "thread artifact badge" })`Doc`,
} satisfies Record<ThreadArtifact["kind"], string | Msg>;

function artifactSymbolName(kind: ThreadArtifact["kind"]): AppSymbolName {
  switch (kind) {
    case "artifact":
      return "star";
    case "plan":
      return "list.bullet.indent";
    case "html":
      return "globe";
    case "image":
      return "photo";
    case "media":
      return "play";
    case "document":
      return "doc.text";
  }
}

function inlineArtifactRelativePath(artifact: ThreadArtifact): string {
  const slug = artifact.title
    .trim()
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, " ");
  if (slug.length === 0) return "plan.md";
  return slug.toLowerCase().endsWith(".md") ? slug : `${slug}.md`;
}

function artifactDescription(
  artifact: ThreadArtifact,
  resolve: ReturnType<typeof useMessages>,
): string {
  const badge = resolve(
    artifact.source === "antigravity_brain"
      ? ARTIFACT_KIND_BADGE.artifact
      : ARTIFACT_KIND_BADGE[artifact.kind],
  );
  const parts = [badge, artifact.displayPath, artifact.summary].filter((part): part is string =>
    Boolean(part && part.trim().length > 0),
  );
  return parts.join(" · ");
}

const EMPTY_SEQUENCE_ATOM = Atom.make<number | null>(null).pipe(
  Atom.withLabel("mobile-thread-artifacts-sequence:empty"),
);

function useThreadArtifactsQuery(environmentId: EnvironmentId | null, threadId: ThreadId | null) {
  const query = useEnvironmentQuery(
    environmentId !== null && threadId !== null
      ? filesystemEnvironment.threadArtifacts({
          environmentId,
          input: { threadId },
        })
      : null,
  );
  const sequence = useAtomValue(
    environmentId !== null && threadId !== null
      ? environmentThreadDetails.sequenceAtom({ environmentId, threadId })
      : EMPTY_SEQUENCE_ATOM,
  );
  const lastSequenceRef = useRef<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes artifacts when the thread stream advances
  useEffect(() => {
    if (sequence === null) return;
    if (lastSequenceRef.current === null) {
      lastSequenceRef.current = sequence;
      return;
    }
    if (lastSequenceRef.current === sequence) return;
    lastSequenceRef.current = sequence;
    const timer = setTimeout(() => {
      query.refresh();
    }, 600);
    return () => clearTimeout(timer);
  }, [sequence, query]);

  return query;
}

export function useThreadArtifactCount(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): number {
  const query = useThreadArtifactsQuery(environmentId, threadId);
  return query.data?.artifacts.length ?? 0;
}

/** Compact Artifacts block rendered above the file tree in ThreadFiles when artifacts exist. */
export function ThreadArtifactsInlineSection(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly cwd: string | null;
  readonly searchQuery?: string;
  readonly onOpenFilePath?: (path: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const query = useThreadArtifactsQuery(props.environmentId, props.threadId);
  const artifacts = query.data?.artifacts ?? [];
  const trimmedSearch = props.searchQuery?.trim().toLowerCase() ?? "";
  const filtered =
    trimmedSearch.length === 0
      ? artifacts
      : artifacts.filter(
          (artifact) =>
            artifact.title.toLowerCase().includes(trimmedSearch) ||
            (artifact.displayPath?.toLowerCase().includes(trimmedSearch) ?? false) ||
            (artifact.summary?.toLowerCase().includes(trimmedSearch) ?? false),
        );

  if (props.threadId === null || filtered.length === 0) return null;
  const activeThreadId = props.threadId;

  const openArtifact = (artifact: ThreadArtifact) => {
    void Haptics.selectionAsync();
    if (artifact.path !== null) {
      if (props.onOpenFilePath) {
        props.onOpenFilePath(artifact.path);
        return;
      }
      navigation.navigate("ThreadFile", {
        environmentId: String(props.environmentId),
        threadId: String(activeThreadId),
        path: fileRoutePathSegments(artifact.path),
      });
      return;
    }
    navigation.navigate("ThreadArtifacts", {
      environmentId: String(props.environmentId),
      threadId: String(activeThreadId),
      ...(props.cwd ? { cwd: props.cwd } : {}),
    });
  };

  return (
    <View className="mx-3 mb-2 mt-1 gap-1.5">
      <View className="flex-row items-center justify-between px-1">
        <Text className="text-xs font-t3-bold uppercase tracking-wide text-foreground-muted">
          {gt`Artifacts`}
        </Text>
        <Text className="text-xs text-foreground-muted">{filtered.length}</Text>
      </View>
      <View className="overflow-hidden rounded-[14px] border-continuous border border-border-subtle bg-grouped-card">
        {filtered.map((artifact, index) => (
          <View
            key={artifact.id}
            className={index > 0 ? "border-t border-border-subtle" : undefined}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={artifact.title}
              onPress={() => openArtifact(artifact)}
              className="min-h-[48px] flex-row items-center gap-2.5 px-3 py-2 active:bg-subtle"
            >
              <SymbolView
                name={artifactSymbolName(artifact.kind)}
                size={16}
                tintColorClassName="accent-icon"
                type="monochrome"
              />
              <View className="min-w-0 flex-1">
                <Text className="text-sm font-t3-medium text-foreground" numberOfLines={1}>
                  {artifact.title}
                </Text>
                <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                  {artifactDescription(artifact, m)}
                </Text>
              </View>
              <SymbolView
                name="chevron.right"
                size={12}
                tintColorClassName="accent-icon-muted"
                type="monochrome"
              />
            </Pressable>
          </View>
        ))}
      </View>
    </View>
  );
}

export function ThreadArtifactsSheet(props: StaticScreenProps<ArtifactsRouteParams>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const threadId = ThreadId.make(props.route.params.threadId);
  const cwd = props.route.params.cwd ?? "/";

  const query = useThreadArtifactsQuery(environmentId, threadId);
  const [inlinePreview, setInlinePreview] = useState<ThreadArtifact | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const artifacts = query.data?.artifacts ?? [];

  const handleRefresh = () => {
    setRefreshing(true);
    query.refresh();
    setTimeout(() => setRefreshing(false), 450);
  };

  const handleOpenArtifact = (artifact: ThreadArtifact) => {
    void Haptics.selectionAsync();
    if (artifact.path !== null) {
      navigation.navigate("ThreadFile", {
        environmentId: String(environmentId),
        threadId: String(threadId),
        path: fileRoutePathSegments(artifact.path),
      });
      return;
    }
    if (artifact.markdown !== undefined) {
      setInlinePreview(artifact);
    }
  };

  if (inlinePreview !== null && inlinePreview.markdown !== undefined) {
    return (
      <SheetPane>
        <SheetHeader
          title={inlinePreview.title}
          subtitle={gt`Plan`}
          onClose={() => setInlinePreview(null)}
          accessibilityLabel={gt`Back to artifacts`}
        />
        <ScreenContent>
          <FileMarkdownPreview
            cwd={cwd}
            environmentId={environmentId}
            markdown={inlinePreview.markdown}
            relativePath={inlineArtifactRelativePath(inlinePreview)}
            threadId={threadId}
          />
        </ScreenContent>
      </SheetPane>
    );
  }

  return (
    <SheetPane>
      <SheetHeader
        title={gt`Artifacts`}
        subtitle={artifacts.length > 0 ? gt`${{ count: artifacts.length }} produced` : undefined}
        onClose={() => navigation.goBack()}
        actions={[
          {
            accessibilityLabel: gt`Refresh artifacts`,
            icon: "arrow.clockwise",
            onPress: handleRefresh,
          },
        ]}
      />
      <ScreenContent>
        {query.isPending && artifacts.length === 0 ? (
          <View className="flex-1 items-center justify-center p-6">
            <AppActivityIndicator size="small" />
          </View>
        ) : artifacts.length === 0 ? (
          <View className="flex-1 items-center justify-center px-6">
            <EmptyState
              title={gt`No artifacts yet`}
              detail={gt`Plans, reports, HTML previews, images, and harness artifacts produced in this thread will appear here.`}
            />
          </View>
        ) : (
          <ScrollView
            className="flex-1"
            contentContainerStyle={{
              paddingHorizontal: 16,
              paddingTop: 12,
              paddingBottom: Math.max(insets.bottom, 16) + 16,
            }}
            refreshControl={<RefreshControl refreshing={refreshing} onRefresh={handleRefresh} />}
          >
            <ListSection title={gt`Produced in this thread`}>
              {artifacts.map((artifact) => (
                <ListActionRow
                  key={artifact.id}
                  icon={artifactSymbolName(artifact.kind)}
                  label={artifact.title}
                  description={artifactDescription(artifact, m)}
                  onPress={() => handleOpenArtifact(artifact)}
                />
              ))}
            </ListSection>
          </ScrollView>
        )}
      </ScreenContent>
    </SheetPane>
  );
}
