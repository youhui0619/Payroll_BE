import { AccessService } from '../auth/access.service';
import { ClaimsService } from './claims.service';

const owner = {
  membershipId: 'membership',
  companyId: 'company',
  userId: 'user',
  employeeId: null,
  isOwner: true,
  grants: [],
};
const service = (db: any) => new ClaimsService(db, new AccessService(db));

const membership = {
  id: 'membership',
  userId: 'user',
  companyId: 'company',
  employeeId: null,
  isOwner: false,
  active: true,
} as any;

function database() {
  const db: any = {
    claimType: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    auditEvent: { create: jest.fn() },
    $transaction: jest.fn(),
  };
  db.$transaction.mockImplementation((input: unknown) =>
    (input as (tx: any) => unknown)(db),
  );
  return db;
}

describe('ClaimsService', () => {
  it('deactivates an active claim type', async () => {
    const db = database();
    db.claimType.findUnique.mockResolvedValue({ id: 'type', active: true });
    db.claimType.update.mockResolvedValue({ id: 'type', active: false });

    await expect(
      service(db).deactivateType(membership, 'type'),
    ).resolves.toEqual({ data: { id: 'type', active: false } });
    expect(db.claimType.update).toHaveBeenCalledWith({
      where: { companyId_id: { companyId: 'company', id: 'type' } },
      data: { active: false },
    });
    expect(db.auditEvent.create).toHaveBeenCalledWith({
      data: {
        companyId: 'company',
        actorId: 'user',
        action: 'CLAIM_TYPE_DEACTIVATED',
        resourceId: 'type',
      },
    });
  });

  it('reactivates an inactive claim type through the same endpoint', async () => {
    const db = database();
    db.claimType.findUnique.mockResolvedValue({ id: 'type', active: false });
    db.claimType.update.mockResolvedValue({ id: 'type', active: true });

    await expect(
      service(db).deactivateType(membership, 'type'),
    ).resolves.toEqual({ data: { id: 'type', active: true } });
    expect(db.claimType.update).toHaveBeenCalledWith({
      where: { companyId_id: { companyId: 'company', id: 'type' } },
      data: { active: true },
    });
    expect(db.auditEvent.create).toHaveBeenCalledWith({
      data: {
        companyId: 'company',
        actorId: 'user',
        action: 'CLAIM_TYPE_ACTIVATED',
        resourceId: 'type',
      },
    });
  });

  describe('pay', () => {
    const approvedClaim = (paymentMethod: string) => ({
      id: 'claim',
      status: 'APPROVED',
      paymentMethod,
      date: new Date('2026-03-10T00:00:00.000Z'),
    });
    const payment = {
      paymentDate: '2026-03-15',
      paymentReference: 'RCPT-001',
    };
    const payDatabase = (paymentMethod: string) => {
      const db = database();
      db.claim = {
        findUnique: jest.fn().mockResolvedValue(approvedClaim(paymentMethod)),
        update: jest.fn().mockImplementation(({ data }: any) => ({
          ...approvedClaim(paymentMethod),
          ...data,
        })),
      };
      db.claimEvent = { create: jest.fn() };
      return db;
    };

    it.each(['CASH', 'BANK_TRANSFER'])(
      'marks an approved %s claim as paid',
      async (paymentMethod) => {
        const db = payDatabase(paymentMethod);

        const result = await service(db).pay(
          membership,
          owner,
          'claim',
          payment,
        );

        expect(result.data).toEqual(
          expect.objectContaining({
            status: 'PAID',
            paymentReference: 'RCPT-001',
          }),
        );
        expect(db.claimEvent.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              action: 'CLAIM_PAID',
              status: 'PAID',
            }),
          }),
        );
      },
    );

    it('refuses to mark a PAYROLL claim as paid outside its payroll run', async () => {
      const db = payDatabase('PAYROLL');

      await expect(
        service(db).pay(membership, owner, 'claim', payment),
      ).rejects.toMatchObject({ status: 409 });
      expect(db.claim.update).not.toHaveBeenCalled();
    });
  });
});
