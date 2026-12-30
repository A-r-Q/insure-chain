import { createRouter, createWebHistory } from 'vue-router';
import HospitalView from '@/views/HospitalView.vue';
import PatientView from '@/views/PatientView.vue';
import InsurerView from '@/views/InsurerView.vue';
import RegulatorView from '@/views/RegulatorView.vue';
import ExplorerView from '@/views/ExplorerView.vue';

const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', redirect: '/hospital' },
    { path: '/hospital', name: 'hospital', component: HospitalView },
    { path: '/patient', name: 'patient', component: PatientView },
    {
      path: '/insurer/:org',
      name: 'insurer',
      component: InsurerView,
      props: true,
    },
    { path: '/regulator', name: 'regulator', component: RegulatorView },
    { path: '/explorer', name: 'explorer', component: ExplorerView },
  ],
});

export default router;
