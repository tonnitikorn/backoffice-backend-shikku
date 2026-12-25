import { Router } from 'express';
import authController from '../controllers/authController';
import branchController from '../controllers/branchController';
import userController from '../controllers/userController';
import categoryController from '../controllers/categoryController';
import brandController from '../controllers/brandController';
import productController from '../controllers/productController';
import stockController from '../controllers/stockController';
import supplierController from '../controllers/supplierController';
import purchaseController from '../controllers/purchaseController';
import shiftController from '../controllers/shiftController';
import memberLevelController from '../controllers/memberLevelController';
import customerController from '../controllers/customerController';
import { promotionRouter, couponRouter } from '../controllers/promotionController';
import expenseController from '../controllers/expenseController';
import saleController from '../controllers/saleController';
import orderController from '../controllers/orderController';
import transferController from '../controllers/transferController';
import refundController from '../controllers/refundController';
import reportController from '../controllers/reportController';
import dashboardController from '../controllers/dashboardController';
import settingsController from '../controllers/settingsController';
import notificationController from '../controllers/notificationController';
import auditLogController from '../controllers/auditLogController';
import stockCountGroupController from '../controllers/stockCountGroupController';
import accountingController from '../controllers/accountingController';
import { accountantScope } from '../middleware/accountantScope';
import { branchScope, staffScope } from '../middleware/staffScope';

const router = Router();

// Must stay first: closes every route below except /auth and /accounting to the accountant role.
router.use(accountantScope);
// Same idea for shop staff (POS, shifts, refunds, customers only), then branch isolation for every non-admin.
router.use(staffScope);
router.use(branchScope);

router.use('/auth', authController);
router.use('/accounting', accountingController);
router.use('/branches', branchController);
router.use('/users', userController);
router.use('/categories', categoryController);
router.use('/brands', brandController);
router.use('/products', productController);
router.use('/stock', stockController);
router.use('/stock-count-groups', stockCountGroupController);
router.use('/suppliers', supplierController);
router.use('/purchases', purchaseController);
router.use('/shifts', shiftController);
router.use('/member-levels', memberLevelController);
router.use('/customers', customerController);
router.use('/promotions', promotionRouter);
router.use('/coupons', couponRouter);
router.use('/expenses', expenseController);
router.use('/sales', saleController);
router.use('/orders', orderController);
router.use('/transfers', transferController);
router.use('/refunds', refundController);
router.use('/reports', reportController);
router.use('/dashboard', dashboardController);
router.use('/settings', settingsController);
router.use('/notifications', notificationController);
router.use('/audit-logs', auditLogController);

export default router;
