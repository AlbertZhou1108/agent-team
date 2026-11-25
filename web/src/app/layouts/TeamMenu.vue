<script setup lang="ts">
import { computed } from 'vue';
import { Button } from '@/components/ui/button';
import { Archive, Ellipsis, PenLine, Pin, FolderMinus } from '@lucide/vue';
import { TEAM_COLORS } from '@/shared/team-colors';
import {
  DropdownMenu as DropdownMenuRoot,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';
import { useTeamOrganization } from '@/stores/team-organization';
const props = defineProps<{
  id: string;
  folder?: boolean;
  name: string;
  archived?: boolean;
}>();
const emit = defineEmits<{ archive: []; rename: [] }>();
const org = useTeamOrganization();
const selectedColor = computed(() =>
  props.folder
    ? org.folders.find((item) => item.id === props.id)?.color
    : org.teams[props.id]?.color,
);
const colors = TEAM_COLORS;
</script>
<template>
  <DropdownMenuRoot>
    <DropdownMenuTrigger as-child
      ><Button
        variant="ghost"
        size="icon-sm"
        class="team-menu-trigger"
        :aria-label="`${name}的菜单`"
        @click.stop
        ><Ellipsis /></Button
    ></DropdownMenuTrigger>
    <DropdownMenuContent class="team-menu" :side-offset="4" align="end">
      <DropdownMenuGroup v-if="!folder" class="flex items-center justify-between gap-2 px-2 py-2" aria-label="颜色标签">
        <DropdownMenuCheckboxItem
          v-for="color in colors"
          :key="color.value"
          :model-value="selectedColor === color.value"
          :aria-label="`${color.label}标签`"
          :title="`${color.label}标签`"
          :class="[
            'size-6 rounded-full border-2 transition-[transform,border-color,padding] duration-(--component-feedback-duration) focus-visible:ring-2 focus-visible:ring-ring',
            selectedColor === color.value ? 'p-0.5' : 'p-0',
          ]"
          :style="{
            backgroundColor: color.value,
            backgroundClip: 'content-box',
            borderColor: selectedColor === color.value ? `oklch(from ${color.value} calc(l * 0.72) calc(c * 1.12) h)` : 'transparent',
          }"
          @select.prevent="org.color(id, selectedColor === color.value ? undefined : color.value, folder)"
        ><template #indicator-icon><span /></template></DropdownMenuCheckboxItem>
      </DropdownMenuGroup>
      <DropdownMenuGroup>
        <DropdownMenuSeparator v-if="!folder" class="team-menu-separator" />
        <DropdownMenuItem
          v-if="!folder"
          class="team-menu-item"
          @select="org.togglePin(id)"
          ><Pin />{{
            org.teams[id]?.pinned ? '取消置顶' : '置顶'
          }}</DropdownMenuItem
        >
        <DropdownMenuItem
          v-if="!folder && !archived"
          class="team-menu-item"
          @select="emit('archive')"
        >
          <Archive data-icon="inline-start" />
          归档
        </DropdownMenuItem>
        <DropdownMenuItem
          v-if="folder"
          class="team-menu-item"
          @select="emit('rename')"
          ><PenLine />重命名文件夹</DropdownMenuItem
        >
        <DropdownMenuItem
          v-if="folder"
          class="team-menu-item"
          @select="org.dissolve(id)"
          ><FolderMinus />解散文件夹</DropdownMenuItem
        >
      </DropdownMenuGroup>
    </DropdownMenuContent>
  </DropdownMenuRoot>
</template>
