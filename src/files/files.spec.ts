import { FilesService } from './files.service';
import { sniff } from './files.utils';
import { Membership } from '@prisma/client';
import { NotFoundException } from '@nestjs/common';
const actor = (employeeId: string | null, grants: any[] = []) => ({
  membershipId: 'membership',
  companyId: 'company',
  userId: 'user',
  employeeId,
  isOwner: false,
  grants,
});
/** Marks claims paid company-wide, nothing else. */
const finance = actor('self', [
  {
    permission: 'claim.pay',
    scope: 'COMPANY',
    locationIds: [],
    departmentIds: [],
  },
]);
describe('private file boundary', () => {
  it('returns no metadata for an unlinked employee without querying files', async () => {
    const db = { storedFile: { findMany: jest.fn() } };
    const result = await new FilesService(
      db as never,
      {} as never,
      {} as never,
    ).list(
      {
        companyId: 'company',
        roles: ['EMPLOYEE'],
        employeeId: null,
      } as Membership,
      actor(null),
      { page: 1, pageSize: 20 },
    );
    expect(result.data).toEqual([]);
    expect(db.storedFile.findMany).not.toHaveBeenCalled();
  });
  it('never downloads a rejected file even with the development bypass', async () => {
    const previous = process.env.ALLOW_UNSCANNED_UPLOADS;
    try {
      process.env.ALLOW_UNSCANNED_UPLOADS = 'true';
      const storage = { get: jest.fn() };
      const service = new FilesService(
        {} as never,
        storage as never,
        {} as never,
      );
      jest
        .spyOn(service, 'authorized')
        .mockResolvedValue({ id: 'file', scanStatus: 'INFECTED' } as never);
      await expect(
        service.download({} as Membership, actor(null), 'file'),
      ).rejects.toMatchObject({ response: { code: 'FILE_QUARANTINED' } });
      expect(storage.get).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.ALLOW_UNSCANNED_UPLOADS;
      else process.env.ALLOW_UNSCANNED_UPLOADS = previous;
    }
  });
  it('sniffs only accepted signatures', () => {
    expect(sniff(Buffer.from('%PDF-1.7'))).toBe('application/pdf');
    expect(sniff(Buffer.from('<script>'))).toBeNull();
  });
  it('does not expose other employee documents to someone with only claim.pay', async () => {
    const db = {
      storedFile: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'file',
          employeeId: 'other',
          category: 'EMPLOYEE_DOCUMENT',
          archived: false,
        }),
      },
    };
    const m = {
      companyId: 'company',
      employeeId: 'self',
      roles: ['FINANCE'],
    } as Membership;
    await expect(
      new FilesService(db as never, {} as never, {} as never).authorized(
        m,
        finance,
        'file',
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(db.storedFile.findUnique).toHaveBeenCalledWith({
      where: { companyId_id: { companyId: 'company', id: 'file' } },
    });
  });
  it('lets claim.pay read claim receipts of employees it reaches', async () => {
    const db = {
      storedFile: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'file',
          employeeId: 'other',
          category: 'CLAIM_RECEIPT',
          claimId: 'claim',
        }),
      },
      claim: { findUnique: jest.fn().mockResolvedValue({ id: 'claim' }) },
    };
    await expect(
      new FilesService(db as never, {} as never, {} as never).authorized(
        { companyId: 'company', roles: ['FINANCE'] } as Membership,
        finance,
        'file',
      ),
    ).resolves.toMatchObject({ id: 'file' });
  });
  it('serves only clean, active company logos publicly', async () => {
    const db = {
      storedFile: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'file',
          category: 'COMPANY_LOGO',
          archived: false,
          scanStatus: 'CLEAN',
        }),
      },
    };
    const storage = { get: jest.fn().mockResolvedValue(Buffer.from('logo')) };
    const result = await new FilesService(
      db as never,
      storage as never,
      {} as never,
    ).publicLogo('file');
    expect(result.bytes).toEqual(Buffer.from('logo'));
    expect(storage.get).toHaveBeenCalledWith('file');
  });
  it('does not serve non-logo files through the public route', async () => {
    const db = {
      storedFile: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'file',
          category: 'EMPLOYEE_DOCUMENT',
          archived: false,
          scanStatus: 'CLEAN',
        }),
      },
    };
    await expect(
      new FilesService(db as never, {} as never, {} as never).publicLogo(
        'file',
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
