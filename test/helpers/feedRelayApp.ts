export const MINIMAL_FEEDRELAY_APP_VUE = `<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';

interface Item {
  id: string;
  title: string;
  status: string;
  pushStatus: string;
}
interface Detail {
  id: string;
}

const deliveryLabels: Record<string, string> = {
  waiting: '等待推送',
  sending: '推送中',
  sent: '已推送',
  attention: '需要关注',
};

const busy = ref(false),
  items = ref<Item[]>([]),
  total = ref(0),
  page = ref(1),
  pageSize = ref(20),
  sourceFilter = ref(''),
  statusFilter = ref(''),
  detail = ref<Detail | null>(null);

async function api<T>(endpoint: string): Promise<T> {
  const res = await fetch('/api' + endpoint, { method: 'GET' });
  if (!res.ok) throw new Error('HTTP ' + String(res.status));
  return (await res.json()) as T;
}

async function act(fn: () => Promise<void>) {
  busy.value = true;
  try {
    await fn();
  } finally {
    busy.value = false;
  }
}

async function load() {
  const result = await api<{ items: Item[]; total: number; page: number }>(
    \`/items?page=\${page.value}&pageSize=\${pageSize.value}&source=\${encodeURIComponent(sourceFilter.value)}&status=\${statusFilter.value}\`,
  );
  items.value = result.items;
  total.value = result.total;
}

async function filter() {
  page.value = 1;
  await act(load);
}

const hasDetail = computed(() => detail.value !== null);

onMounted(() => {
  void act(load);
});
</script>

<template>
  <main class="updates-page" :data-has-detail="String(hasDetail)">
    <div class="filter-bar">
      <label
            >推送状态<select v-model="statusFilter" @change="filter">
              <option value="">全部状态</option>
              <option v-for="(name, key) in deliveryLabels" :key="key" :value="key">
                {{ name }}
              </option>
            </select></label
          >
    </div>
    <p class="count">共 {{ total }} 条</p>
    <table class="updates-table">
      <tbody>
        <tr v-for="item in items" :key="item.id">
          <td class="update-title-cell"><a :href="'#items/' + item.id">{{ item.title }}</a></td>
          <td>{{ item.status }}</td>
        </tr>
      </tbody>
    </table>
  </main>
</template>
`;
